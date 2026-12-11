'use strict';

// The repo-registry watch coalescing:
// ONE watcher event → ONE bounded refresh pass.
//
// Before this change `_scheduleWatchRefresh(repoPath)` armed one debounce timer PER path, and
// each timer called `refresh({ project })` on its own. A single fs.watch event on a commonDir
// shared by a whole repo's linked worktrees fans out to every path registered under that dir
// — so one event enqueued N independent passes, each fanning out its own
// _mapBounded(4) statusV2 spawns at once. The fix: one shared pending Set behind one debounce
// timer, drained by exactly
// one pass, with a single follow-up pass for anything signalled while a pass runs.
//
// Everything here is fake and fully injected — a fake scheduler (no sleeps), a fake fs.watch
// (no real FSEvents), and a fake db/gitRead (no real git, no real DB). Mirrors the
// construction in tests-integration/review-registry-watch.test.js.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');
const { createReviewRepoRegistry } = require('../lib/review-repo-registry');

// --- Fake scheduler: setTimeout/setInterval driven by an explicit `advance(ms)`, no sleeps.
// `pendingTimeouts()` counts the armed one-shot timers (not the sweep interval) so a test can
// assert "exactly one debounce timer is armed" / "close() cleared it" directly.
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
  function pendingTimeouts() {
    let n = 0;
    for (const t of timers.values()) if (t.intervalMs == null) n += 1;
    return n;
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
  return { setTimeoutFn, clearTimeoutFn, setIntervalFn, clearIntervalFn: clearTimeoutFn, advance, now: () => now, pendingTimeouts };
}

// --- Fake fs.watch: records the listener per dir and lets a test fire it explicitly. Handles
// are real EventEmitters because production calls `.on('error', …)` on every handle. The
// listener set is kept accessible so a test can simulate a late event after close().
function createFakeWatch() {
  const listeners = new Map(); // dir -> Set<fn>
  function watch(dir, _opts, listener) {
    if (!listeners.has(dir)) listeners.set(dir, new Set());
    listeners.get(dir).add(listener);
    const handle = new EventEmitter();
    handle.dir = dir;
    handle.closeCalls = 0;
    handle.close = () => { handle.closeCalls += 1; listeners.get(dir)?.delete(listener); };
    return handle;
  }
  function fire(dir) {
    const set = listeners.get(dir);
    if (!set || set.size === 0) throw new Error(`no fake watcher registered for ${dir}`);
    for (const fn of [...set]) fn('change', path.basename(dir));
  }
  const callbacksFor = (dir) => [...(listeners.get(dir) || [])];
  return { watch, fire, callbacksFor, listeners };
}

// --- Minimal db stub: the mirror is built from listReviewRepos() once at construction, and a
// watch pass only ever writes through updateReviewRepoStatus(). No real DB is opened.
function createFakeDb(rows) {
  const byPath = new Map(rows.map((r) => [r.path, { ...r }]));
  return {
    listReviewRepos: () => [...byPath.values()].map((r) => ({ ...r })),
    upsertReviewRepo: async (row) => { byPath.set(row.path, { ...row }); },
    updateReviewRepoStatus: async (p, patch) => { const r = byPath.get(p); if (r) Object.assign(r, patch); },
    deleteReviewRepo: async (p) => { byPath.delete(p); },
  };
}

// A linked-worktree row: its own git_dir under the shared commonDir, so _watchRepo registers
// every repo against the ONE shared commonDir (the fan-out shape).
function worktreeRow(baseDir, commonDir, index) {
  return {
    path: path.join(baseDir, `wt-${index}`),
    kind: 'linked',
    repo_root: path.join(baseDir, 'primary'),
    git_dir: path.join(commonDir, 'worktrees', `wt-${index}`),
    source: 'worktree',
    admitted: 1,
    reject_reason: '',
    first_seen: '2026-01-01T00:00:00.000Z',
    last_seen: '2026-01-01T00:00:00.000Z',
    last_session_at: '',
    // Deliberately not the key _computeStatusKey() derives (all-zero stat fallbacks), so every
    // row spawns a statusV2 on its first pass — matching "each repo spawns".
    status_key: 'stale-from-a-previous-boot',
    status_json: JSON.stringify({ commonDir }),
    status_at: 0,
  };
}

// A primary row whose git_dir IS its commonDir (one watched dir), so a single event fires for
// exactly one repo — used by the follow-up-pass test.
function primaryRow(dir) {
  const repoPath = path.join(dir, 'repo');
  const gitDir = path.join(repoPath, '.git');
  return {
    path: repoPath,
    kind: 'primary',
    repo_root: repoPath,
    git_dir: gitDir,
    source: 'sessions',
    admitted: 1,
    reject_reason: '',
    first_seen: '2026-01-01T00:00:00.000Z',
    last_seen: '2026-01-01T00:00:00.000Z',
    last_session_at: '',
    status_key: 'stale-from-a-previous-boot',
    status_json: '{}',
    status_at: 0,
  };
}

function buildRegistry({ db, gitRead, scheduler, fakeWatch, broadcast }) {
  return createReviewRepoRegistry({
    db,
    gitRead,
    sessionFeed: async () => ({ entries: [], stale: false }),
    readSources: () => ({ auto: true, roots: [], hidden: [] }),
    broadcast: broadcast || (() => {}),
    now: () => scheduler.now(),
  }, {
    watch: fakeWatch.watch,
    setTimeoutFn: scheduler.setTimeoutFn,
    clearTimeoutFn: scheduler.clearTimeoutFn,
    setIntervalFn: scheduler.setIntervalFn,
    clearIntervalFn: scheduler.clearIntervalFn,
    watchDebounceMs: 500,
    // Large and never advanced past in these tests, so the sweep interval cannot add spawns.
    sweepIntervalMs: 3_600_000,
  });
}

describe('review-repo-registry watch coalescing', () => {
  test('one event on a commonDir shared by 428 worktrees runs exactly one pass, max 4 concurrent statusV2', async () => {
    const REPO_COUNT = 428;
    const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-coalesce-a-')));
    const commonDir = path.join(baseDir, 'primary', '.git');
    const rows = [];
    for (let i = 0; i < REPO_COUNT; i++) rows.push(worktreeRow(baseDir, commonDir, i));
    const db = createFakeDb(rows);

    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();
    const broadcasts = [];
    const statusCalls = [];
    let inFlight = 0;
    let maxInFlight = 0;

    async function gitRead(op, payload) {
      if (op !== 'statusV2') throw new Error(`unexpected gitRead op: ${op}`);
      statusCalls.push(payload.cwd);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve)); // yield so overlapping calls are observable
      inFlight -= 1;
      return { branch: 'main', upstream: '', ahead: 0, behind: 0, changed: 0, untracked: 0, wtSig: `sig:${payload.cwd}` };
    }

    const registry = buildRegistry({ db, gitRead, scheduler, fakeWatch, broadcast: (p) => broadcasts.push(p.slice()) });
    try {
      // ONE event on the shared commonDir — the watcher callback fans it out to all 428 paths.
      fakeWatch.fire(commonDir);
      assert.equal(scheduler.pendingTimeouts(), 1, '428 signals must coalesce into exactly ONE debounce timer');

      await scheduler.advance(500);
      await waitFor(() => statusCalls.length === REPO_COUNT, { label: 'the single pass refreshed every repo' });

      assert.equal(statusCalls.length, REPO_COUNT, 'every repo must be refreshed exactly once');
      assert.ok(maxInFlight <= 4, `max concurrent statusV2 must be ≤ 4, got ${maxInFlight}`);
      assert.equal(broadcasts.length, 1, 'exactly ONE refresh pass must run (evidence: one broadcast)');
      assert.equal(broadcasts[0].length, REPO_COUNT, 'the one pass must cover all 428 signalled paths');

      // Nothing was signalled while the pass ran, so no follow-up pass may be armed.
      await scheduler.advance(60000);
      assert.equal(statusCalls.length, REPO_COUNT, 'no second pass may run');
      assert.equal(broadcasts.length, 1, 'still exactly one pass');
    } finally {
      registry.close();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test('an event during a running pass produces exactly one follow-up pass covering the newly signalled path', async () => {
    const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-coalesce-b-')));
    const rowA = primaryRow(path.join(baseDir, 'a'));
    const rowB = primaryRow(path.join(baseDir, 'b'));
    const gitDirA = rowA.git_dir;
    const gitDirB = rowB.git_dir;
    const db = createFakeDb([rowA, rowB]);

    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();
    const broadcasts = [];
    const statusCalls = [];
    let releaseA = null;
    let aStarted = false;

    async function gitRead(op, payload) {
      if (op !== 'statusV2') throw new Error(`unexpected gitRead op: ${op}`);
      statusCalls.push(payload.cwd);
      if (payload.cwd === rowA.path && !aStarted) {
        aStarted = true;
        await new Promise((resolve) => { releaseA = resolve; }); // hold pass 1 open
      }
      return { branch: 'main', upstream: '', ahead: 0, behind: 0, changed: 0, untracked: 0, wtSig: `sig:${payload.cwd}` };
    }

    const registry = buildRegistry({ db, gitRead, scheduler, fakeWatch, broadcast: (p) => broadcasts.push(p.slice()) });
    try {
      fakeWatch.fire(gitDirA); // arms the one debounce timer for repo A
      assert.equal(scheduler.pendingTimeouts(), 1, 'the event must arm exactly one debounce timer');
      await scheduler.advance(500); // fires _runWatchPass → pass 1 targets [A], then blocks on A's statusV2
      await waitFor(() => aStarted, { label: 'pass 1 reached its statusV2 call' });
      assert.equal(broadcasts.length, 0, 'pass 1 is still running');

      // This event lands WHILE pass 1 is running — it must not start a second concurrent pass.
      fakeWatch.fire(gitDirB);
      assert.equal(statusCalls.length, 1, 'the mid-pass event must not spawn anything on its own');
      assert.equal(scheduler.pendingTimeouts(), 0, 'a mid-pass signal must not arm a second timer yet');

      releaseA();
      await waitFor(() => broadcasts.length === 1, { label: 'pass 1 finished and broadcast' });
      assert.deepEqual(broadcasts[0], [rowA.path], 'pass 1 covers only the path signalled before it started');

      // The follow-up pass is now armed through the same debounce path.
      await waitFor(() => scheduler.pendingTimeouts() === 1, { label: 'exactly one follow-up pass armed' });
      await scheduler.advance(500);
      await waitFor(() => broadcasts.length === 2, { label: 'the follow-up pass broadcast' });
      assert.deepEqual(broadcasts[1], [rowB.path], 'the single follow-up pass covers exactly the newly signalled path');

      // Nothing else was signalled, so there must be no third pass.
      await scheduler.advance(60000);
      assert.equal(broadcasts.length, 2, 'exactly one follow-up pass ran, no third');
      assert.deepEqual(statusCalls, [rowA.path, rowB.path], 'exactly one statusV2 per signalled path across both passes');
    } finally {
      registry.close();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test('close() clears the armed timer, and an event after close() schedules nothing', async () => {
    const baseDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-registry-coalesce-d-')));
    const row = primaryRow(baseDir);
    const db = createFakeDb([row]);

    const scheduler = createFakeScheduler();
    const fakeWatch = createFakeWatch();
    let calls = 0;

    async function gitRead(op) {
      if (op !== 'statusV2') throw new Error(`unexpected gitRead op: ${op}`);
      calls += 1;
      return { branch: 'main', upstream: '', ahead: 0, behind: 0, changed: 0, untracked: 0, wtSig: '' };
    }

    const registry = buildRegistry({ db, gitRead, scheduler, fakeWatch });
    try {
      fakeWatch.fire(row.git_dir);
      // Capture the registered callback BEFORE close() tears the watched dir down, so a late
      // event (one already queued by the OS when the handle closed) can still be delivered.
      const lateCallbacks = fakeWatch.callbacksFor(row.git_dir);
      assert.equal(lateCallbacks.length, 1, 'the repo git dir must have one registered listener');
      assert.equal(scheduler.pendingTimeouts(), 1, 'the event must have armed the one debounce timer');

      registry.close();
      assert.equal(scheduler.pendingTimeouts(), 0, 'close() must clear the armed watch timer');

      await scheduler.advance(60000);
      assert.equal(calls, 0, 'no refresh pass may run after close()');

      for (const cb of lateCallbacks) cb('change', 'repo');
      assert.equal(scheduler.pendingTimeouts(), 0, 'an event after close() must not arm a timer');

      await scheduler.advance(60000);
      assert.equal(calls, 0, 'still no refresh pass after a post-close event');
    } finally {
      registry.close();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
