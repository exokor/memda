'use strict';

// Watcher /
// sweep / single-flight coverage for the review_repos registry's statusV2 status_key cache.
// Lives in tests-integration/ (not tests/, which is at its file-count ceiling) — every
// fixture is a real temp git repo on disk, closed/removed in after().
//
// Fake clock + fake fs.watch throughout (no wall-clock asserts, no sleeps) — the
// registry's watch/setIntervalFn/setTimeoutFn/now are all injectable opts (see
// lib/review-repo-registry.js).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { waitFor } = require('../../../tools/wait-for');

// Count real 'status' spawns the same way tests-integration/review-registry.test.js does:
// wrap child_process.execFile BEFORE git-utils.js (module-scope `const { execFile } =
// require('child_process')`) captures it.
const childProcess = require('node:child_process');
const _originalExecFile = childProcess.execFile;
let _statusSpawns = 0;
childProcess.execFile = function countedExecFile(cmd, args, ...rest) {
  if (cmd === 'git' && Array.isArray(args) && args.includes('status')) _statusSpawns++;
  return _originalExecFile.call(this, cmd, args, ...rest);
};

const tempDb = require('../tests/helpers/temp-db');
const { createReviewRepoRegistry } = require('../lib/review-repo-registry');
const { createReviewReposStore } = require('../lib/storage/review-repos-store');
const { scanReviewRoots } = require('../lib/review-root-scan');
const gitUtils = require('../git-utils'); // captured AFTER the monkey-patch above

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function gitRead(op, payload) {
  if (op === 'statusV2') return await gitUtils.statusPorcelainV2(payload.cwd);
  if (op === 'getDefaultDiffStat') return { diffStat: await gitUtils.getDefaultDiffStat(payload.cwd) };
  if (op === 'getBranch') return { branch: await gitUtils.getBranch(payload.cwd) };
  // The discover()-coalescing test exercises the root feed too.
  if (op === 'scanRoots') return { candidates: await scanReviewRoots(payload.roots, payload.depth) };
  if (op === 'listWorktrees') return { worktrees: await gitUtils.listWorktrees(payload.cwd) };
  if (op === 'repoFacts') {
    const out = await gitUtils.git(payload.cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']);
    const lines = String(out || '').trim().split('\n').filter(Boolean);
    const commonDir = lines[2] ? path.resolve(payload.cwd, lines[2]) : null;
    return { toplevel: lines[0] || null, gitDir: lines[1] || null, commonDir };
  }
  throw new Error(`unsupported gitRead op: ${op}`);
}

// --- Fake scheduler: setTimeout/setInterval driven by an explicit `advance(ms)`, no sleeps.
function createFakeScheduler() {
  let now = 0;
  let nextId = 1;
  const timers = new Map(); // id -> { at, fn, intervalMs }
  function setTimeoutFn(fn, ms) {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, ms || 0), fn, intervalMs: null });
    return { __fakeTimerId: id, unref() { return this; } };
  }
  function clearTimeoutFn(handle) {
    if (handle && handle.__fakeTimerId != null) timers.delete(handle.__fakeTimerId);
  }
  function setIntervalFn(fn, ms) {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(1, ms || 0), fn, intervalMs: Math.max(1, ms || 0) });
    return { __fakeTimerId: id, unref() { return this; } };
  }
  async function advance(ms) {
    const target = now + ms;
    for (;;) {
      let nextEntry = null;
      for (const entry of timers.values()) {
        if (entry.at <= target && (!nextEntry || entry.at < nextEntry.at)) nextEntry = entry;
      }
      if (!nextEntry) break;
      now = nextEntry.at;
      if (nextEntry.intervalMs != null) nextEntry.at = now + nextEntry.intervalMs;
      else {
        for (const [id, entry] of timers) if (entry === nextEntry) { timers.delete(id); break; }
      }
      await nextEntry.fn();
    }
    now = target;
  }
  return { setTimeoutFn, clearTimeoutFn, setIntervalFn, clearIntervalFn: clearTimeoutFn, advance, now: () => now };
}

// --- Fake fs.watch: records the listener per dir; tests fire it explicitly (or never, for
// the sweep-fallback test) instead of depending on real inotify/FSEvents timing.
// The returned handle is a real EventEmitter, because
// production now calls `.on('error', …)` on every handle it creates — a bare `{ close() }`
// object would throw a TypeError where the real code expects a Node watcher.
function createFakeWatch() {
  const listeners = new Map(); // dir -> Set<fn>
  const handles = []; // every handle ever created, in creation order
  const handlesByDir = new Map(); // dir -> handle[] (creation order)
  function watch(dir, _opts, listener) {
    if (!listeners.has(dir)) listeners.set(dir, new Set());
    listeners.get(dir).add(listener);
    const handle = new EventEmitter();
    handle.dir = dir;
    handle.closeCalls = 0;
    handle.close = () => {
      handle.closeCalls += 1;
      listeners.get(dir)?.delete(listener);
    };
    handles.push(handle);
    if (!handlesByDir.has(dir)) handlesByDir.set(dir, []);
    handlesByDir.get(dir).push(handle);
    return handle;
  }
  function fire(dir, times = 1) {
    const set = listeners.get(dir);
    if (!set || set.size === 0) throw new Error(`no fake watcher registered for ${dir}`);
    for (let i = 0; i < times; i++) for (const fn of set) fn('change', path.basename(dir));
  }
  return { watch, fire, listeners, handles, handlesByDir };
}

describe('review-repo-registry watch/sweep/single-flight', () => {
  let dir;
  let repoPath;
  let gitDir;
  let db;
  let store;

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-watch-')));
    repoPath = path.join(dir, 'repo');
    fs.mkdirSync(repoPath, { recursive: true });
    git(repoPath, ['init', '-q', '-b', 'main']);
    git(repoPath, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);
    gitDir = path.join(repoPath, '.git');

    db = require('../db');
    tempDb.cloneDb(dir, { dbModule: db, name: 'watch-task-manager.db' });
    store = createReviewReposStore(db.getDomainDb);

    const nowIso = new Date().toISOString();
    store.upsertReviewRepo({
      path: repoPath,
      kind: 'primary',
      repo_root: repoPath,
      git_dir: gitDir,
      source: 'sessions',
      admitted: 1,
      reject_reason: '',
      first_seen: nowIso,
      last_seen: nowIso,
      last_session_at: nowIso,
      status_key: '',
      status_json: '{}',
      status_at: 0,
    });
  });

  after(() => {
    try { db.closeDb(); } catch { /* expected: best-effort close in test teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('(a) a 200-event watch storm in 1s schedules exactly one debounced refresh', async () => {
    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();
    let debounceTimerScheduled = 0;
    const countingSetTimeout = (fn, ms) => {
      debounceTimerScheduled++;
      return scheduler.setTimeoutFn(fn, ms);
    };

    const registry = createReviewRepoRegistry({
      db: store,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
      now: () => scheduler.now(),
    }, {
      watch: fakeWatch.watch,
      setTimeoutFn: countingSetTimeout,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      watchDebounceMs: 500,
      sweepIntervalMs: 60000,
    });

    _statusSpawns = 0;
    // 200 events within the same synchronous tick ("1s" of wall clock — the fake clock
    // never advances during this loop, so this literally IS "200 events in <1s").
    for (let i = 0; i < 200; i++) fakeWatch.fire(gitDir);

    assert.equal(debounceTimerScheduled, 1, 'the storm must coalesce into exactly one scheduled debounce timer');

    await scheduler.advance(500); // fires the debounce timer, which kicks off refresh() fire-and-forget
    // The registry's debounce callback deliberately doesn't await refresh() (fire-and-forget,
    // matches the sweep/watch pattern) — wait for the real async statusV2 spawn to land
    // rather than asserting on the fake clock's advance() return alone.
    await waitFor(() => _statusSpawns === 1, { label: 'storm-triggered refresh completed' });
    assert.equal(_statusSpawns, 1, 'exactly one statusV2 spawn should result from the storm');

    registry.close();
  });

  test('(b) sweep fallback: a real index change is picked up on the next sweep tick when watch never fires; no-op sweeps broadcast nothing', async () => {
    const scheduler = createFakeScheduler();
    const deadWatch = () => ({ close() {}, on() { return this; } }); // never invokes the listener — watch is "broken"
    const broadcastCalls = []; // { paths, generatedAt }[]

    const registry = createReviewRepoRegistry({
      db: store,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: (paths) => broadcastCalls.push(paths.slice()),
      now: () => scheduler.now(),
    }, {
      watch: deadWatch,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      watchDebounceMs: 500,
      sweepIntervalMs: 60000,
    });

    // Prime the cached status_key with a first refresh (force, so it always spawns once).
    _statusSpawns = 0;
    await registry.refresh({ project: repoPath, force: true, reason: 'prime' });
    assert.equal(_statusSpawns, 1, 'the priming refresh should spawn exactly once');

    // A second immediate (non-force) refresh must be a no-op: the on-disk key hasn't changed.
    await registry.refresh({ project: repoPath, reason: 'no-op-check' });
    assert.equal(_statusSpawns, 1, 'an unchanged repo must not spawn again without force');

    // A sweep tick over an UNCHANGED repo must broadcast NOTHING — the
    // registry's own 60s sweep timer calls refresh() with no `project` (targets every
    // mirrored repo) and no force, so this is the exact shape server.js's timers produce.
    broadcastCalls.length = 0;
    await scheduler.advance(60000); // fires the sweep interval once, itself fire-and-forget
    // The sweep callback doesn't return/await its refresh() promise (fire-and-forget, same
    // as the watch debounce), so its no-op path (which still awaits real
    // fs.promises.stat calls) may not have settled yet. Never a literal setTimeout
    // sleep here — instead, await our OWN refresh() call for the same path: since
    // _refreshOne single-flights per path (refreshInFlight), if the sweep's own in-flight
    // work for repoPath hasn't finished yet this call returns that SAME promise, so
    // awaiting it deterministically waits for the sweep tick to settle either way.
    await registry.refresh({ project: repoPath, reason: 'settle-probe' });
    assert.equal(_statusSpawns, 1, 'a sweep tick over an unchanged repo must not spawn');
    assert.deepEqual(broadcastCalls, [], 'a sweep tick over unchanged repos must broadcast 0 times');

    // Mutate the repo for real (git add changes the index mtime/size) — the watcher is dead,
    // so only the 60s sweep can notice this.
    fs.writeFileSync(path.join(repoPath, 'tracked.txt'), 'v1\n');
    git(repoPath, ['add', 'tracked.txt']);

    broadcastCalls.length = 0;
    await scheduler.advance(60000); // fires the sweep interval a second time (t=120000)
    // Wait for the broadcast itself, not just the spawn count — the spawn count increments
    // as soon as the child process launches, which is BEFORE refresh()'s own broadcast call
    // (which only runs after the DB write + mirror update complete), so waiting on the
    // spawn count alone races ahead of the assertion below.
    await waitFor(() => broadcastCalls.length === 1, { label: 'sweep-triggered broadcast completed' });
    assert.equal(_statusSpawns, 2, 'the sweep tick should detect the changed key and refresh exactly once more');
    // This sweep tick changed exactly one repo, so it must broadcast exactly once, with
    // exactly that path — never the "targets" shape (every mirrored path) a pre-fix sweep
    // tick would have broadcast regardless of whether anything changed.
    assert.equal(broadcastCalls.length, 1, 'a sweep tick after one repo changed must broadcast exactly once');
    assert.deepEqual(broadcastCalls[0], [repoPath], 'the broadcast must name exactly the one repo that changed');

    registry.close();
  });

  // The regression the whole design exists for — an UNINDEXED edit (no `git add`) moves no
  // git-dir status_key input, so only a `workTree:true` refresh may see it. The
  // key-only path must stay blind, and a following create must be counted too.
  // Its OWN real repo (not the shared fixture above): the earlier tests write into that
  // one, and sharing it would make this test depend on their leftovers. The DB is the
  // file's existing singleton-backed clone — cloning a second DB mid-file would call
  // initDb again while the outer before()'s clone is still open (never initDb without
  // closeDb), and deleting this test's temp dir would then pull the DB out from under
  // every later test in the file.
  test('(c2) a workTree refresh sees an unindexed edit and a create; the key-only path stays blind', async () => {
    const c2Dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-untracked-c2-')));
    const c2Repo = path.join(c2Dir, 'repo');
    fs.mkdirSync(c2Repo, { recursive: true });
    git(c2Repo, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(c2Repo, 'tracked.txt'), 'v1\n');
    git(c2Repo, ['add', 'tracked.txt']);
    git(c2Repo, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'init']);

    const nowIso = new Date().toISOString();
    store.upsertReviewRepo({
      path: c2Repo, kind: 'primary', repo_root: c2Repo, git_dir: path.join(c2Repo, '.git'),
      source: 'sessions', admitted: 1, reject_reason: '', first_seen: nowIso, last_seen: nowIso,
      last_session_at: nowIso, status_key: '', status_json: '{}', status_at: 0,
    });

    const scheduler = createFakeScheduler();
    const registry = createReviewRepoRegistry({
      db: store,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
      now: () => scheduler.now(),
    }, {
      watch: () => ({ close() {}, on() { return this; } }),
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      watchDebounceMs: 500,
      sweepIntervalMs: 60000,
      admissionEnv: { home: c2Dir, tmpRoots: [], scratchRoot: path.join(c2Dir, '__unused_scratch__') },
    });

    const card = () => registry.snapshot().projects.find((p) => p.path === c2Repo);
    try {
      // Prime the cached status_key (force always spawns once). refresh() is awaited, so
      // each check below necessarily observes a statusV2 that STARTED after the write
      // preceding it — no explicit tick sequencer is needed.
      await registry.refresh({ project: c2Repo, force: true, reason: 'prime' });
      assert.equal(card().fileCount, 0, 'a clean repo starts at 0 files');

      // (i) Append to the tracked file with NO `git add` — the index mtime/size never moves.
      fs.writeFileSync(path.join(c2Repo, 'tracked.txt'), 'unindexed edit\n');

      // The key-only path (the registry's own 60s sweep / fs.watch shape) must stay blind.
      const keyOnly = await registry.refresh({ project: c2Repo, reason: 'key-only' });
      assert.deepEqual(keyOnly.changed, [], 'without workTree the unchanged git-dir key must still short-circuit');
      assert.equal(card().fileCount, 0, 'fileCount stays 0 on the key-only path');

      // The workTree path sees it.
      const workTreeOne = await registry.refresh({ project: c2Repo, reason: 'sweep-30s', workTree: true });
      assert.deepEqual(workTreeOne.changed, [c2Repo], 'a workTree refresh must report the repo that gained an unindexed edit');
      assert.equal(card().fileCount, 1, 'the unindexed edit must move fileCount 0 → 1');
      assert.equal(card().untracked, 0, 'the edit is a tracked change, not an untracked file');

      // (ii) Now create a new (untracked) file — the next workTree tick counts it.
      fs.writeFileSync(path.join(c2Repo, 'new.txt'), 'brand new\n');
      const workTreeTwo = await registry.refresh({ project: c2Repo, reason: 'sweep-30s', workTree: true });
      assert.deepEqual(workTreeTwo.changed, [c2Repo], 'the create must also be reported by a workTree refresh');
      assert.equal(card().fileCount, 2, 'fileCount must go 1 → 2 with the new file');
      assert.equal(card().untracked, 1, 'exactly one file is untracked');

      // The key-only path is blind to the new file too (the index was never touched).
      const keyOnlyTwo = await registry.refresh({ project: c2Repo, reason: 'key-only-2' });
      assert.deepEqual(keyOnlyTwo.changed, [], 'the key-only path must not see the create either');
    } finally {
      registry.close();
      // Drop this test's row (keyed by the unique temp path) so later tests see the same
      // store they started with; the store and its DB belong to the outer before()/after().
      try { store.deleteReviewRepo(c2Repo); } catch { /* expected: row cleanup is best-effort in test teardown */ }
      fs.rmSync(c2Dir, { recursive: true, force: true });
    }
  });

  test('(c) two concurrent refresh() calls for one path perform exactly one status spawn', async () => {
    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();

    const registry = createReviewRepoRegistry({
      db: store,
      gitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
      now: () => scheduler.now(),
    }, {
      watch: fakeWatch.watch,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      watchDebounceMs: 500,
      sweepIntervalMs: 60000,
    });

    _statusSpawns = 0;
    await Promise.all([
      registry.refresh({ project: repoPath, force: true, reason: 'a' }),
      registry.refresh({ project: repoPath, force: true, reason: 'b' }),
    ]);
    assert.equal(_statusSpawns, 1, 'concurrent refreshes for the same path must single-flight into one status spawn');

    registry.close();
  });

  // fs.watch delivery is platform-dependent; a nested Git ref write can produce
  // parent-directory events on APFS. Correctness is covered by the injected
  // watcher/sweep and status-key tests, rather than an OS-event absence claim.

  // (e) discover() used to just return the SAME in-flight promise for a
  // second call, silently dropping whatever sources() change the second caller wanted
  // reflected. Now a call that arrives while one is already running sets a "rerun" flag +
  // reason, and gets back a promise for ONE follow-up pass (queued, not stacked) that runs
  // once the in-flight pass finishes — so N calls arriving mid-flight collapse into exactly
  // one rerun, not N reruns, and the rerun always sees whatever `sources` is CURRENT by the
  // time it actually starts (not whatever it was when the second caller called discover()).
  test('(e) two discover() calls while a slow sessionFeed is pending run the feed exactly twice; final snapshot reflects the second call\'s sources', async () => {
    const rootsDir = path.join(dir, 'e-roots');
    const rootRepo = path.join(rootsDir, 'root-repo');
    fs.mkdirSync(rootRepo, { recursive: true });
    git(rootRepo, ['init', '-q', '-b', 'main']);
    git(rootRepo, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);

    let feedCalls = 0;
    let releaseFirstFeed;
    const firstFeedGate = new Promise((resolve) => { releaseFirstFeed = resolve; });
    async function slowSessionFeed() {
      feedCalls += 1;
      if (feedCalls === 1) await firstFeedGate; // only the FIRST call is slow/gated
      return { entries: [], stale: false };
    }

    const registry = createReviewRepoRegistry({
      db: store,
      gitRead,
      sessionFeed: slowSessionFeed,
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
    }, { admissionEnv: { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') } });

    // Call 1 starts the (now in-flight) pass; sessionFeed's synchronous prefix runs before
    // its first `await`, so feedCalls is already 1 by the time discover() returns.
    const p1 = registry.discover({ reason: 'first' });
    assert.equal(feedCalls, 1, 'the first call must have already entered sessionFeed synchronously');

    // Call 2 arrives while call 1 is still in flight — it must NOT get p1 back (that would
    // silently drop its sources change) and must NOT start a second pass immediately either
    // (that would double-count as a THIRD run once combined with the rerun).
    const p2 = registry.discover({ reason: 'second' });
    assert.notEqual(p1, p2, 'the second (coalesced) caller must get a distinct promise, not the first pass\'s promise');
    assert.equal(feedCalls, 1, 'the coalesced second call must not start its own pass while one is in flight');

    // The sources change the second caller cares about — applied AFTER call 2 was issued,
    // proving the eventual rerun reads `sources` fresh at rerun-time, not at call-2 time.
    await registry.setSources({ addRoot: rootsDir });

    releaseFirstFeed();
    await Promise.all([p1, p2]);

    assert.equal(feedCalls, 2, 'sessionFeed must run exactly twice: once for the in-flight pass, once for the single coalesced rerun');

    const snap = registry.snapshot();
    assert.deepEqual((snap.sources.roots || []).map((r) => r.path || r), [rootsDir], 'the final snapshot must reflect the SECOND call\'s (later) sources');
    assert.ok(snap.projects.some((p) => p.path === fs.realpathSync(rootRepo)), 'the repo under the root added between call 1 and call 2 must be admitted by the coalesced rerun pass');

    registry.close();
  });

  // (f) a transient scanRoots failure (worker restart, a slow pass hitting
  // its own timeout under load) used to be indistinguishable from "this root legitimately
  // has zero repos" — the deletion sweep then deleted every root-sourced row and broadcast
  // their removal, only for the next successful pass to re-upsert them all. Now a failed
  // scan preserves every 'root' row untouched (zero deleteReviewRepo calls), and the next
  // successful pass produces the exact same rows back (no re-creation — first_seen/source
  // survive; only last_seen/status bookkeeping is expected to churn).
  test('(f) a failed root scan preserves existing root-sourced rows; the next successful pass reproduces them unchanged', async () => {
    const rootsDir = path.join(dir, 'scan-failure-roots');
    const repoA = path.join(rootsDir, 'repo-a');
    const repoB = path.join(rootsDir, 'repo-b');
    for (const repoPath2 of [repoA, repoB]) {
      fs.mkdirSync(repoPath2, { recursive: true });
      git(repoPath2, ['init', '-q', '-b', 'main']);
      git(repoPath2, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);
    }
    const realA = fs.realpathSync(repoA);
    const realB = fs.realpathSync(repoB);

    let deleteCalls = 0;
    const countingStore = {
      listReviewRepos: store.listReviewRepos,
      upsertReviewRepo: store.upsertReviewRepo,
      updateReviewRepoStatus: store.updateReviewRepoStatus,
      deleteReviewRepo: (p) => { deleteCalls += 1; return store.deleteReviewRepo(p); },
    };

    let scanShouldFail = false;
    async function flakyGitRead(op, payload) {
      if (op === 'scanRoots') {
        if (scanShouldFail) throw new Error('worker restart (simulated)');
        return { candidates: await scanReviewRoots(payload.roots, payload.depth) };
      }
      return gitRead(op, payload);
    }

    const registry = createReviewRepoRegistry({
      db: countingStore,
      gitRead: flakyGitRead,
      sessionFeed: async () => ({ entries: [], stale: false }),
      readSources: () => ({ auto: true, roots: [rootsDir], hidden: [] }),
      broadcast: () => {},
    }, { admissionEnv: { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') } });

    // Seed pass: both repos admitted with source 'root'.
    await registry.discover({ reason: 'seed' });
    let snap = registry.snapshot();
    const seededA = snap.projects.find((p) => p.path === realA);
    const seededB = snap.projects.find((p) => p.path === realB);
    assert.ok(seededA && seededB, 'both repos must be admitted on the seed pass');
    assert.equal(seededA.source, 'root');

    // Flaky pass: scanRoots throws — both rows must survive, zero deletes.
    scanShouldFail = true;
    deleteCalls = 0;
    await registry.discover({ reason: 'flaky' });
    snap = registry.snapshot();
    assert.equal(deleteCalls, 0, 'a failed root scan must not delete any root-sourced row');
    assert.ok(snap.projects.some((p) => p.path === realA), 'repo A must survive the failed pass');
    assert.ok(snap.projects.some((p) => p.path === realB), 'repo B must survive the failed pass');

    // Recovery pass: scanRoots works again — same 2 rows, not re-created (first_seen/source
    // survive from the seed pass, not the flaky one).
    scanShouldFail = false;
    await registry.discover({ reason: 'recovered' });
    snap = registry.snapshot();
    const recoveredA = snap.projects.find((p) => p.path === realA);
    const recoveredB = snap.projects.find((p) => p.path === realB);
    assert.ok(recoveredA && recoveredB, 'both repos must be present again after recovery');
    assert.equal(recoveredA.source, 'root');
    assert.equal(recoveredB.source, 'root');

    registry.close();
  });

  // (g) (a) a discover() mirror.set (sessions/last_session_at) landing
  // WHILE a concurrent _refreshOne's statusV2 await is still pending must not be clobbered by
  // _refreshOne's own mirror.set once it resolves — the merge must apply status fields onto
  // whatever is CURRENT, not onto the `row` _refreshOne captured at entry. (b) a statusV2
  // rejection must not persist the freshly-computed status_key — a real on-disk change during
  // a worker-down blip must still be picked up once the worker recovers, not look "already
  // current" forever.
  test('(g) (a) a discover() sessions update mid-flight is not clobbered by the racing refresh; (b) a statusV2 failure does not persist the new key', async () => {
    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();

    let gateStatusV2 = false;
    let releaseStatusV2Gate;
    let statusV2Gate = null;
    let statusV2ShouldFail = false;
    async function gatedGitRead(op, payload) {
      if (op === 'statusV2') {
        if (gateStatusV2) {
          statusV2Gate = new Promise((resolve) => { releaseStatusV2Gate = resolve; });
          await statusV2Gate;
        }
        if (statusV2ShouldFail) throw new Error('statusV2 worker down (simulated)');
      }
      return gitRead(op, payload);
    }

    let sessionRound = 0;
    async function sessionFeedRound1() {
      sessionRound = 1;
      return { entries: [{ cwd: repoPath, mostRecent: '2026-01-01T00:00:00.000Z', sessions: [{ id: 'round-1', modifiedAt: '2026-01-01T00:00:00.000Z' }] }], stale: false };
    }
    async function sessionFeedRound2() {
      sessionRound = 2;
      return { entries: [{ cwd: repoPath, mostRecent: '2026-01-02T00:00:00.000Z', sessions: [{ id: 'round-1', modifiedAt: '2026-01-01T00:00:00.000Z' }, { id: 'round-2', modifiedAt: '2026-01-02T00:00:00.000Z' }] }], stale: false };
    }
    let currentSessionFeed = sessionFeedRound1;

    const registry = createReviewRepoRegistry({
      db: store,
      gitRead: gatedGitRead,
      sessionFeed: async () => currentSessionFeed(),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
      now: () => scheduler.now(),
    }, {
      watch: fakeWatch.watch,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      watchDebounceMs: 500,
      sweepIntervalMs: 60000,
      admissionEnv: { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') },
    });

    // Seed: admit repoPath through sessions (round 1), fully refreshed once (force, ungated).
    await registry.discover({ reason: 'seed' });
    await registry.refresh({ project: repoPath, force: true, reason: 'seed-refresh' });

    // Gate statusV2, start a refresh() for repoPath, then run a discover() with round-2
    // sessions while that refresh's statusV2 await is still pending.
    gateStatusV2 = true;
    const refreshPromise = registry.refresh({ project: repoPath, force: true, reason: 'racing-refresh' });
    await waitFor(() => statusV2Gate !== null, { label: 'racing refresh reached the statusV2 gate' });

    currentSessionFeed = sessionFeedRound2;
    const discoverPromise = registry.discover({ reason: 'mid-flight-sessions-update' });
    await waitFor(() => sessionRound === 2, { label: 'discover() re-ran the session feed' });

    releaseStatusV2Gate();
    gateStatusV2 = false;
    await Promise.all([refreshPromise, discoverPromise]);

    const cardAfterRace = registry.snapshot().projects.find((p) => p.path === repoPath);
    assert.ok(cardAfterRace, 'the row must still exist after the race');
    assert.equal(cardAfterRace.lastSessionAt, '2026-01-02T00:00:00.000Z', 'the discover() mid-flight sessions update must survive, not be clobbered by the racing refresh');
    assert.deepEqual(cardAfterRace.sessions.map((s) => s.id).sort(), ['round-1', 'round-2'], 'the mid-flight sessions update must be present, not overwritten with the stale entry-time row');

    // (b) now force statusV2 itself to fail — the previously-stored status_key must
    // survive so a real on-disk change picked up in the (failed) key computation isn't
    // silently treated as "already current" once the worker recovers.
    fs.writeFileSync(path.join(repoPath, 'status-failure.txt'), 'v1\n');
    git(repoPath, ['add', 'status-failure.txt']);

    // Not `force` here on purpose: the point is that the KEY mismatch (from the real fs
    // change above) alone drives a real statusV2 attempt, both times — `changed` reflects
    // `changedTargets` (not the client-refresh `targets` shape) precisely because this isn't
    // a force/client-refresh call.
    statusV2ShouldFail = true;
    const failedResult = await registry.refresh({ project: repoPath, reason: 'failing-refresh' });
    assert.deepEqual(failedResult.changed, [], 'a refresh whose statusV2 fails must report nothing changed');

    statusV2ShouldFail = false;
    _statusSpawns = 0;
    const recoveredResult = await registry.refresh({ project: repoPath, reason: 'recovery-refresh' });
    assert.deepEqual(recoveredResult.changed, [repoPath], 'once statusV2 recovers, the real on-disk change from during the outage must still be picked up');

    registry.close();
  });

  // (h) close() during an awaited discover() must not let that pass arm new
  // watchers once it finishes, and must not let a coalesced rerun (queued by a second
  // discover() call arriving mid-flight) actually start.
  test('(h) close() during an awaited discover() creates no new watcher and runs no coalesced rerun', async () => {
    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();
    let watchCallCount = 0;
    const countingWatch = (...args) => { watchCallCount += 1; return fakeWatch.watch(...args); };

    // A brand-new repo never previously admitted/watched — the seeded `repoPath` from the
    // outer before() is already in watchedDirs by the time this test runs (constructor +
    // earlier tests' discover() passes), so _watchDir's own per-dir dedup would mask whether
    // _watchRepo's `closed` guard actually fired. This one starts from zero watchers.
    const freshRepoPath = path.join(dir, 'h-fresh-repo');
    fs.mkdirSync(freshRepoPath, { recursive: true });
    git(freshRepoPath, ['init', '-q', '-b', 'main']);
    git(freshRepoPath, ['-c', 'user.email=t@t.invalid', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);

    let feedCalls = 0;
    let releaseFeedGate;
    const feedGate = new Promise((resolve) => { releaseFeedGate = resolve; });
    async function slowSessionFeed() {
      feedCalls += 1;
      if (feedCalls === 1) await feedGate; // only the first call blocks
      return { entries: [{ cwd: freshRepoPath, mostRecent: '', sessions: [{ id: 'h', modifiedAt: new Date().toISOString() }] }], stale: false };
    }

    const registry = createReviewRepoRegistry({
      db: store,
      gitRead,
      sessionFeed: slowSessionFeed,
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
      now: () => scheduler.now(),
    }, {
      watch: countingWatch,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      watchDebounceMs: 500,
      sweepIntervalMs: 60000,
      admissionEnv: { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') },
    });

    const baselineWatchCalls = watchCallCount; // the constructor's own _watchRepo(p, row) pass over the seeded mirror row

    const p1 = registry.discover({ reason: 'first' });
    assert.equal(feedCalls, 1, 'the first call must have already entered sessionFeed synchronously');

    // A second call arrives mid-flight — queues a coalesced rerun that must never actually run.
    const p2 = registry.discover({ reason: 'second' });
    assert.notEqual(p1, p2);

    registry.close();
    const watchCallsRightAfterClose = watchCallCount;

    releaseFeedGate();
    const [, result2] = await Promise.all([p1, p2]);

    assert.equal(feedCalls, 1, 'close() must prevent the coalesced rerun from ever calling sessionFeed again');
    assert.equal(result2.reason, 'closed', 'the coalesced caller must still get its promise settled, with a closed marker, not hang forever');
    assert.equal(watchCallCount, watchCallsRightAfterClose, 'no new fs.watch() call must happen once close() has run, even though the in-flight discover() pass kept going');
    assert.equal(watchCallCount, baselineWatchCalls, 'the in-flight pass that finished after close() must not have armed any new watcher either');
  });

  // On macOS libuv broadcasts ONE
  // FSEventStreamStart failure (UV_EMFILE) to every directory watcher in the loop, on the
  // ASYNC path (src/unix/fsevents.c). A synchronous try/catch around watchFn() is not an
  // 'error' listener, so before this fix the EventEmitter threw out of `onchange` and the
  // whole CTM process exited ("EMFILE: too many open files, watch", 13 s after a dev restart).
  test('(i) a watcher error is reported once, drops the dir, and the next discover() pass re-watches it', async () => {
    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();
    const warns = [];
    const originalWarn = console.warn;

    // Earlier tests in this file run their own discover() passes whose deletion sweep drops any
    // row a feed didn't reproduce — so the outer before()'s row for repoPath is NOT assumed to
    // still be there. Re-seed it here (idempotent upsert; the row is keyed by the unique temp
    // path) so the constructor's own _watchRepo pass has exactly this repo to watch.
    const nowIso = new Date().toISOString();
    store.upsertReviewRepo({
      path: repoPath, kind: 'primary', repo_root: repoPath, git_dir: gitDir,
      source: 'sessions', admitted: 1, reject_reason: '', first_seen: nowIso, last_seen: nowIso,
      last_session_at: nowIso, status_key: '', status_json: '{}', status_at: 0,
    });

    const registry = createReviewRepoRegistry({
      db: store,
      gitRead,
      sessionFeed: async () => ({ entries: [{ cwd: repoPath, mostRecent: '', sessions: [{ id: 'i', modifiedAt: new Date().toISOString() }] }], stale: false }),
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
      now: () => scheduler.now(),
    }, {
      watch: fakeWatch.watch,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      watchDebounceMs: 500,
      sweepIntervalMs: 60000,
      // repoPath lives under os.tmpdir(), which defaultAdmissionEnv() rejects as 'temp' — same
      // override tests (g)/(h) use so a discover() pass re-admits the seeded repo.
      admissionEnv: { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') },
    });

    // Capture console.warn (restored in the finally) so the "reported once" claim is measured,
    // not assumed.
    console.warn = (...args) => { warns.push(args); };
    const watchErrorWarns = () => warns.filter((args) => args[0] === '[review-registry] watch error');
    try {
      const firstHandles = fakeWatch.handlesByDir.get(gitDir) || [];
      assert.equal(firstHandles.length, 1, 'the constructor must have watched the seeded repo git dir exactly once');
      const handle = firstHandles[0];
      assert.equal(handle.listenerCount('error'), 1, 'every FSWatcher handle must carry exactly one error listener');
      assert.equal(watchErrorWarns().length, 0, 'no watch error is reported before one happens');

      // The broadcast error must not throw, must close the handle exactly once, and
      // must be reported once, for that dir.
      assert.doesNotThrow(
        () => handle.emit('error', Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE' })),
        'emitting the libuv broadcast error must not throw out of the EventEmitter',
      );
      assert.equal(handle.closeCalls, 1, 'the errored handle must be closed exactly once');
      assert.deepEqual(watchErrorWarns(), [['[review-registry] watch error', gitDir, 'EMFILE']], 'exactly one warn naming the dir and the code');
      assert.equal((fakeWatch.listeners.get(gitDir) || new Set()).size, 0, 'the errored handle must stop listening');

      // The next pass re-creates the handle. discover() is the re-watch path — the 60 s
      // sweep calls refresh({reason:'sweep'}), which does NOT re-enter _watchRepo.
      await registry.discover({ reason: 're-watch-after-error' });
      const secondHandles = fakeWatch.handlesByDir.get(gitDir) || [];
      assert.equal(secondHandles.length, 2, 'the next discover() pass must create a fresh handle for the dropped dir');
      assert.notEqual(secondHandles[1], handle, 'the re-watch must be a NEW handle, not the errored one');

      // A second failure on the NEW handle for the SAME dir reports nothing new (warned once
      // per dir, via warnedWatchDirs).
      const secondHandle = secondHandles[1];
      assert.doesNotThrow(() => secondHandle.emit('error', Object.assign(new Error('EMFILE'), { code: 'EMFILE' })));
      assert.equal(secondHandle.closeCalls, 1, 'the second errored handle must also be closed exactly once');
      assert.equal(watchErrorWarns().length, 1, 'a second failure for the same dir must not warn again');

      // close() must not touch either errored handle again: both entries were already deleted
      // by their own listeners.
      assert.doesNotThrow(() => registry.close(), 'close() after an errored (dropped) dir must not throw');
      assert.equal(handle.closeCalls, 1, 'close() must not close the errored handle a second time');
      assert.equal(secondHandle.closeCalls, 1, 'close() must not close the second errored handle a second time');
    } finally {
      console.warn = originalWarn;
    }
  });

  // Meta test: libuv's one-failure-errors-every-handle broadcast, at production-ish scale —
  // 11 repos x 3 watched dirs (gitDir, commonDir/refs, commonDir) = 33 dirs. Mirrors
  // "Broadcast error to all handles" (src/unix/fsevents.c) with a single synchronous loop.
  test('(j) meta: an FSEvents-style broadcast drops every dir, and one more pass re-watches them all', async () => {
    const META_REPO_COUNT = 11;
    const metaRoot = path.join(dir, 'j-meta');
    const metaRepos = [];
    for (let i = 0; i < META_REPO_COUNT; i++) {
      const p = path.join(metaRoot, `repo-${i}`);
      fs.mkdirSync(p, { recursive: true });
      metaRepos.push(p);
    }
    // A linked-worktree shape (gitDir = .git/worktrees/wt, commonDir = .git) so each repo watches
    // all three dirs _watchRepo knows about. No real git needed: the fake gitRead below answers
    // repoFacts, and the injected watcher never touches the filesystem.
    async function metaGitRead(op, payload) {
      if (op === 'repoFacts') {
        const common = path.join(payload.cwd, '.git');
        return { toplevel: payload.cwd, gitDir: path.join(common, 'worktrees', 'wt'), commonDir: common };
      }
      if (op === 'listWorktrees') return { worktrees: [] };
      return gitRead(op, payload);
    }

    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();
    const warns = [];
    const originalWarn = console.warn;
    const metaSessionFeed = async () => ({
      entries: metaRepos.map((p) => ({ cwd: p, mostRecent: '', sessions: [{ id: `j-${p}`, modifiedAt: new Date().toISOString() }] })),
      stale: false,
    });

    const registry = createReviewRepoRegistry({
      db: store,
      gitRead: metaGitRead,
      sessionFeed: metaSessionFeed,
      readSources: () => ({ auto: true, roots: [], hidden: [] }),
      broadcast: () => {},
      now: () => scheduler.now(),
    }, {
      watch: fakeWatch.watch,
      setTimeoutFn: scheduler.setTimeoutFn,
      clearTimeoutFn: scheduler.clearTimeoutFn,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      watchDebounceMs: 500,
      sweepIntervalMs: 60000,
      admissionEnv: { home: dir, tmpRoots: [], scratchRoot: path.join(dir, '__unused_scratch__') },
    });

    // The three dirs _watchRepo watches for each meta repo (the linked-worktree shape above).
    // Scoping every assertion to THESE dirs keeps earlier tests' leftover store rows — which
    // this pass's deletion sweep unwatches — out of the counts.
    const metaDirs = [];
    for (const p of metaRepos) {
      const common = path.join(p, '.git');
      metaDirs.push(path.join(common, 'worktrees', 'wt'), path.join(common, 'refs'), common);
    }

    console.warn = (...args) => { warns.push(args); };
    const watchErrorWarns = () => warns.filter((args) => args[0] === '[review-registry] watch error');
    const metaHandlesFor = (index) => metaDirs.map((d) => (fakeWatch.handlesByDir.get(d) || [])[index]);
    try {
      await registry.discover({ reason: 'meta-seed' });
      assert.ok(metaRepos.length >= 10, `the fixture must produce at least 10 repos, got ${metaRepos.length}`);
      assert.ok(metaDirs.length >= 30, `the fixture must produce at least 30 watched dirs, got ${metaDirs.length}`);
      const seeded = metaHandlesFor(0);
      assert.ok(seeded.every(Boolean), 'every meta dir must have been watched by the seed pass');
      assert.equal(new Set(seeded).size, seeded.length, 'one distinct handle per dir (no dir watched twice)');
      assert.equal(seeded.length, metaDirs.length);

      // The broadcast: one synchronous loop over EVERY meta handle, exactly as libuv errors every
      // directory watcher in the loop when FSEventStreamStart fails.
      const broadcastError = Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE', syscall: 'watch', errno: -24 });
      assert.doesNotThrow(() => {
        for (const h of seeded) h.emit('error', broadcastError);
      }, 'a broadcast to every handle must not throw');
      assert.ok(seeded.every((h) => h.closeCalls === 1), 'every errored handle must be closed exactly once');
      assert.equal(watchErrorWarns().length, metaDirs.length, `every dir must be reported exactly once (got ${watchErrorWarns().length} of ${metaDirs.length})`);

      // "Every dir dropped": the next pass re-creates a handle for EVERY dir, so each dir's
      // handle list grows from 1 to 2 — nothing was left half-dropped.
      await registry.discover({ reason: 'meta-re-watch' });
      const missing = metaDirs.filter((d) => (fakeWatch.handlesByDir.get(d) || []).length !== 2);
      assert.deepEqual(missing, [], 'every dir must be re-watched exactly once by the next pass');
      const rewatching = metaHandlesFor(1);
      assert.ok(rewatching.every(Boolean));
      assert.equal(new Set(rewatching).size, rewatching.length, 'the re-watch pass must create a distinct handle per dir');

      // And no new warning for the same dirs on a second broadcast.
      assert.doesNotThrow(() => {
        for (const h of rewatching) h.emit('error', broadcastError);
      });
      assert.equal(watchErrorWarns().length, metaDirs.length, 'a second broadcast for the same dirs must not warn again');
      assert.ok(rewatching.every((h) => h.closeCalls === 1), 'each re-watched handle must be closed exactly once');

      assert.doesNotThrow(() => registry.close(), 'close() after a full broadcast must not throw');
      assert.ok([...seeded, ...rewatching].every((h) => h.closeCalls === 1), 'close() must not re-close any errored handle');
    } finally {
      console.warn = originalWarn;
      for (const p of metaRepos) {
        try { store.deleteReviewRepo(p); } catch { /* expected: row cleanup is best-effort in test teardown */ }
      }
      fs.rmSync(metaRoot, { recursive: true, force: true });
    }
  });
});
