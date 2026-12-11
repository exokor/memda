'use strict';

// Bounded per-directory watch budget + ENOSPC episode (lib/fs-watcher-watch-budget.js and its
// wiring in lib/fs-watcher/init/01.js).
//
// Symptom: attaching one non-recursive fs.watch per project directory exhausts the machine's watch
// limit (`fs.inotify.max_user_watches` on Linux) and logs one `ENOSPC: System limit for number of
// file watchers reached` per failed attach. The count must be O(1) in the number of project dirs,
// and a watch-limit failure must be reported once per episode, not once per directory.
//
// All fixtures here are synthetic (temp dirs under os.tmpdir()); no session ids, personal values
// or real home paths. The `watch` seam (JsonlWatcher's constructor option) is a fake EventEmitter
// handle, so nothing touches a real fs.watch and no process is spawned — hence the unit tier.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const { JsonlWatcher } = require('../lib/fs-watcher');
const {
  selectWatchSet,
  isWatchLimitError,
  createWatchLimitEpisode,
  DEFAULT_MAX_WATCHES,
  DEFAULT_ACTIVE_WINDOW_MS,
} = require('../lib/fs-watcher-watch-budget');

let tmpRoot;
const liveWatchers = [];

beforeEach(() => { tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fs-watch-budget-'))); });
afterEach(() => {
  for (const w of liveWatchers.splice(0)) { try { w.stop(); } catch { /* teardown only */ } }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* teardown only */ }
});

function track(watcher) { liveWatchers.push(watcher); return watcher; }

/** A synthetic project tree: `count` dirs, each holding one `session-<i>.jsonl`. */
function buildProjectsFixture(name, count) {
  const dir = path.join(tmpRoot, name);
  for (let i = 0; i < count; i += 1) {
    const projectDir = path.join(dir, `project-${i}`);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, `session-${i}.jsonl`), '{"type":"session_meta"}\n');
  }
  // Canonical: the watcher compares against root.canonical (realpath), and the fake watch keys on
  // the directory it is handed. (os.tmpdir() itself is canonical here, so this is a no-op on Linux
  // and keeps the prefix check exact on a symlinked /tmp.)
  return fs.realpathSync(dir);
}

/** Set a directory's mtime (seconds since epoch) so the active-window/ranking is deterministic. */
function setDirMtime(dir, secondsAgo) {
  const t = (Date.now() - secondsAgo * 1000) / 1000;
  fs.utimesSync(dir, t, t);
}

/**
 * The fake watch delivers sync-attach failures on process.nextTick (like lib/watch-worker-client.js).
 * The LAST attach of a scan therefore fires its error after the scan promise resolves, so a test that
 * counts delivered errors has to let the microtask+macrotask queues drain first.
 */
const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Count the per-directory index walks of a watcher. `_attachWalkStepsAsync` is an async generator,
 * so the spy returns the real generator object and the callers' `yield*` keeps working.
 */
function spyWalks(watcher) {
  const spy = { total: 0, dirs: [] };
  const original = watcher._attachWalkStepsAsync.bind(watcher);
  watcher._attachWalkStepsAsync = (...args) => {
    spy.total += 1;
    spy.dirs.push(args[0]);
    return original(...args);
  };
  return spy;
}

/** The watcher's own tuning constants (set when lib/fs-watcher.js loads). */
function budgetTuning() {
  return require('../lib/fs-watcher/state');
}

/**
 * The `watch` injection seam. Mirrors lib/watch-worker-client.js's handle contract
 * ({ close(), on('error') }) and delivers a sync-attach failure ASYNCHRONOUSLY, exactly like the
 * real client (the caller attaches its 'error' listener after watch() returns).
 *
 * `failAfter` counts PROJECT-dir attaches only (the root-dir watch is a single extra call), so a
 * test can say "ENOSPC from the (K+1)-th project dir on".
 */
function installFakeWatch({ projectRoot, failAfter = Number.POSITIVE_INFINITY, code = 'ENOSPC', shouldFail = null } = {}) {
  const handles = [];
  const calls = { total: 0, project: 0 };
  const watch = (dir, _options, listener) => {
    calls.total += 1;
    const isProjectDir = String(dir).startsWith(`${projectRoot}${path.sep}`);
    if (isProjectDir) calls.project += 1;
    const handle = new EventEmitter();
    handle.dir = dir;
    handle.closes = 0;
    handle.listener = listener;
    handle.close = function close() { this.closes += 1; };
    handles.push(handle);
    const overLimit = shouldFail ? shouldFail() : calls.project > failAfter;
    if (isProjectDir && overLimit) {
      process.nextTick(() => {
        const error = new Error(`${code}: System limit for number of file watchers reached, watch '${dir}'`);
        error.code = code;
        error.syncAttach = true;
        handle.emit('error', error);
      });
    }
    return handle;
  };
  return { calls, handles, watch };
}

describe('fs-watcher watch budget: selectWatchSet/isWatchLimitError/createWatchLimitEpisode', () => {
  it('selectWatchSet keeps only active dirs, ranks most-recently-modified first and caps the count', () => {
    const candidates = [
      { key: 'old', mtimeMs: 1_000 },
      { key: 'mid', mtimeMs: 900_000 },
      { key: 'new', mtimeMs: 999_000 },
      { key: 'newer', mtimeMs: 999_500 },
    ];
    const picked = selectWatchSet(candidates, { now: 1_000_000, activeWindowMs: 100_000, maxWatches: 2 });
    assert.deepEqual([...picked].sort(), ['new', 'newer'], 'top-2 by mtime, inside the window');
  });

  it('selectWatchSet excludes everything when nothing is inside the window, and keeps mtime ties in caller order', () => {
    assert.equal(selectWatchSet([{ key: 'a', mtimeMs: 0 }], { now: 1_000_000, activeWindowMs: 1_000, maxWatches: 8 }).size, 0);
    const tied = selectWatchSet(
      [{ key: 'first', mtimeMs: 500 }, { key: 'second', mtimeMs: 500 }],
      { now: 1_000, activeWindowMs: 1_000, maxWatches: 1 },
    );
    assert.equal(tied.size, 1, 'the cap is honoured even when every mtime ties');
    assert.ok(tied.has('first'), 'a stable sort keeps the caller order on ties');
  });

  it('selectWatchSet falls back to the default cap for a non-positive/NaN cap and tolerates an empty list', () => {
    const one = Array.from({ length: 5 }, (_, i) => ({ key: `k${i}`, mtimeMs: 1_000 + i }));
    assert.equal(selectWatchSet(one, { now: 10_000, activeWindowMs: 10_000, maxWatches: 0 }).size, 5);
    assert.equal(selectWatchSet(one, { now: 10_000, activeWindowMs: 10_000, maxWatches: Number.NaN }).size, 5);
    assert.equal(selectWatchSet([], { now: 1, activeWindowMs: 1, maxWatches: 3 }).size, 0);
    assert.ok(DEFAULT_MAX_WATCHES >= 1 && DEFAULT_ACTIVE_WINDOW_MS > 0);
  });

  it('isWatchLimitError matches ENOSPC/EMFILE/ENFILE (case-insensitively) and nothing else', () => {
    for (const code of ['ENOSPC', 'enospc', 'EMFILE', 'ENFILE']) {
      assert.equal(isWatchLimitError({ code }), true, `${code} is a watch-limit code`);
    }
    for (const code of ['ENOENT', 'EACCES', '', undefined]) {
      assert.equal(isWatchLimitError({ code }), false, `${String(code)} is not a watch-limit code`);
    }
    assert.equal(isWatchLimitError(null), false);
    assert.equal(isWatchLimitError(undefined), false);
  });

  it('the episode reports only its first failure, suspends for a backoff, and a probe that survives clears it', () => {
    let clock = 1_000;
    const episode = createWatchLimitEpisode({ backoffMs: 60_000 });
    const err = Object.assign(new Error('boom'), { code: 'ENOSPC' });
    assert.equal(episode.isActive(), false);
    assert.equal(episode.noteFailure(err, clock), true, 'the first failure of a new episode is reported');
    assert.equal(episode.noteFailure(err, clock), false, 'later failures in the same episode are silent');
    assert.equal(episode.snapshot().failures, 2);
    assert.equal(episode.isSuspended(clock), true, 'attaches are suspended inside the backoff');
    clock += 60_001;
    assert.equal(episode.isSuspended(clock), false, 'the backoff elapsed: one probe may be attempted');
    assert.equal(episode.isActive(), true, '...but the episode is still open until a probe survives');
    // A failed probe renews the suspension and clears the probe flag, so the next pass re-probes.
    assert.equal(episode.noteFailure(err, clock), false);
    assert.equal(episode.snapshot().probing, false);
    assert.equal(episode.snapshot().failures, 3);
    assert.equal(episode.isSuspended(clock), true, 'the failed probe renews the suspension');
    // A probe that survives to the next pass ends the episode...
    episode.noteProbe();
    assert.equal(episode.snapshot().probing, true);
    episode.noteSuccess();
    assert.equal(episode.isActive(), false);
    // ...so a later exhaustion is a NEW episode and is reported again.
    assert.equal(episode.noteFailure(err, clock), true);
  });
});

describe('fs-watcher watch budget: the scan attaches at most the cap', () => {
  it('600 project dirs produce exactly `maxWatches` live handles, all 600 still indexed', async () => {
    const dir = buildProjectsFixture('cap-600', 600);
    const { calls, handles, watch } = installFakeWatch({ projectRoot: dir });
    const w = track(new JsonlWatcher({ projectsDir: dir, watch, maxWatches: 50, scanBudgetMs: Number.POSITIVE_INFINITY }));

    await w._scanAndWatchAsync();

    assert.equal(calls.project, 50, 'exactly the cap is attached (main attaches all 600)');
    assert.equal(w.watchedDirsSnapshot().length, 50);
    assert.ok(w.watchedDirsSnapshot().length <= 50, 'the live watch count never exceeds the cap');
    assert.equal(w.getKnownFiles().size, 600, 'every dir outside the cap is still walked/indexed');
    assert.equal(handles.filter((h) => h.dir.startsWith(`${dir}${path.sep}`)).length, 50);
  });

  it('dirs older than the active window are not watched but stay indexed, and a promoted dir evicts the least-recent', async () => {
    const dir = buildProjectsFixture('window', 3);
    const x = path.join(dir, 'project-0');
    const y = path.join(dir, 'project-1');
    const z = path.join(dir, 'project-2');
    setDirMtime(x, 300);
    setDirMtime(y, 200);
    setDirMtime(z, 100);
    const { handles, watch } = installFakeWatch({ projectRoot: dir });
    const w = track(new JsonlWatcher({
      projectsDir: dir, watch, maxWatches: 2, activeWindowMs: 7 * 24 * 3600 * 1000,
      scanBudgetMs: Number.POSITIVE_INFINITY,
    }));

    await w._scanAndWatchAsync();
    assert.deepEqual([...w.watchedDirsSnapshot()].sort(), [y, z].sort(), 'the two most recent dirs are watched');
    assert.equal(w.getKnownFiles().size, 3, 'the stale dir is still indexed');

    // The stale dir becomes active: it must be promoted, evicting the least-recently-modified watch.
    setDirMtime(x, 1);
    await w._scanAndWatchAsync();
    assert.deepEqual([...w.watchedDirsSnapshot()].sort(), [x, z].sort(), 'x is promoted, y is evicted');
    const yHandle = handles.find((h) => h.dir === y);
    assert.ok(yHandle, 'y had a handle');
    assert.equal(yHandle.closes, 1, 'the evicted dir handle is closed, not leaked');
  });
});

describe('fs-watcher watch budget: steady-state cost of the unwatched dirs', () => {
  // The cap means most dirs are unwatched, and pass 2 runs every 60 s: walking all of them every
  // scan is the CPU regression these tests pin down. Unchanged dirs ride a bounded round-robin.
  const UNWATCHED = 550; // 600 fixture dirs, cap 50

  function steadyFixture(name, count) {
    const dir = buildProjectsFixture(name, count);
    const { watch } = installFakeWatch({ projectRoot: dir });
    const w = track(new JsonlWatcher({
      projectsDir: dir, watch, maxWatches: 50, scanBudgetMs: Number.POSITIVE_INFINITY,
    }));
    return { dir, w };
  }

  /** A dir the cap left unwatched: push its mtime far outside the active window. */
  function makeUnwatched(dir, index) {
    const target = path.join(dir, `project-${index}`);
    setDirMtime(target, 30 * 24 * 3600);
    return target;
  }

  it('a second scan with nothing changed re-walks only the bounded round-robin quota', async () => {
    const { dir, w } = steadyFixture('steady-600', 600);
    const walks = spyWalks(w);

    await w._scanAndWatchAsync();
    assert.equal(walks.total, 600, 'the first scan walks every dir (50 attach walks + 550 index walks)');
    assert.equal(w.getKnownFiles().size, 600);

    const tuning = budgetTuning();
    const quota = Math.min(
      tuning.UNWATCHED_WALKS_MAX,
      Math.max(w._rescanDirsPerTick, Math.ceil(UNWATCHED / tuning.UNWATCHED_CYCLE_SCANS)),
    );
    walks.total = 0;
    walks.dirs = [];
    await w._scanAndWatchAsync();
    assert.equal(walks.total, quota, 'an unchanged scan walks exactly the round-robin quota');
    assert.ok(walks.total <= tuning.UNWATCHED_WALKS_MAX, 'the per-scan walk count is hard-capped');
    assert.ok(walks.total * 4 < UNWATCHED, 'steady-state cost is an order of magnitude below walking all');

    // The round-robin still covers every unwatched dir within the documented number of scans.
    const seen = new Set(walks.dirs);
    for (let i = 0; i < tuning.UNWATCHED_CYCLE_SCANS * 2 && seen.size < UNWATCHED; i += 1) {
      walks.dirs = [];
      await w._scanAndWatchAsync();
      for (const d of walks.dirs) seen.add(d);
    }
    assert.equal(seen.size, UNWATCHED, 'every unwatched dir is re-walked within the documented cycle');
  });

  it('a new file in an unwatched dir is indexed on the very next scan (the dir mtime changed)', async () => {
    const { dir, w } = steadyFixture('steady-new', 600);
    const target = makeUnwatched(dir, 599); // outside the active window → outside the cap
    await w._scanAndWatchAsync();
    assert.ok(!w.watchedDirsSnapshot().includes(target), 'the dir is not watched');
    const added = path.join(target, 'session-late.jsonl');
    assert.ok(!w.getKnownFiles().has(added), 'the new file is not known yet');

    fs.writeFileSync(added, '{"type":"session_meta"}\n'); // creating a file moves the dir mtime
    const walks = spyWalks(w);
    await w._scanAndWatchAsync();

    assert.ok(walks.dirs.includes(target), 'the changed dir is walked immediately, not left to the round-robin');
    // Tight, so the walk cannot have come from the round-robin cursor happening to land on the
    // target: `target` is no longer in the unchanged set, so this scan walks the quota for the
    // remaining 549 unwatched dirs PLUS the one changed dir, and nothing else.
    const tuning = budgetTuning();
    const quota = Math.min(
      tuning.UNWATCHED_WALKS_MAX,
      Math.max(w._rescanDirsPerTick, Math.ceil((UNWATCHED - 1) / tuning.UNWATCHED_CYCLE_SCANS)),
    );
    assert.equal(walks.total, quota + 1, 'the changed dir is the only extra walk');
    assert.ok(w.getKnownFiles().has(added), 'the new file is indexed');
  });

  it('an append in an unwatched dir is seen within the documented round-robin cycle', async () => {
    const { dir, w } = steadyFixture('steady-append', 600);
    const target = makeUnwatched(dir, 599); // unchanged dir mtime for the whole test
    await w._scanAndWatchAsync();
    assert.ok(!w.watchedDirsSnapshot().includes(target), 'the dir is not watched');
    const file = path.join(target, 'session-599.jsonl');
    const tuning = budgetTuning();

    // An append does NOT move the dir mtime, so only the round-robin can notice it.
    const dirMtimeBefore = fs.statSync(target).mtimeMs;
    const changes = [];
    w.on('file-change', (e) => { if (e.filePath === file) changes.push(e); });
    fs.appendFileSync(file, '{"type":"assistant","text":"synthetic"}\n');
    assert.equal(fs.statSync(target).mtimeMs, dirMtimeBefore, 'the append leaves the dir mtime alone');

    let scans = 0;
    while (scans < tuning.UNWATCHED_CYCLE_SCANS && changes.length === 0) {
      await w._scanAndWatchAsync();
      scans += 1;
    }
    assert.equal(changes.length, 1, `the append is seen (${scans} scans, cycle cap ${tuning.UNWATCHED_CYCLE_SCANS})`);
    assert.ok(scans <= tuning.UNWATCHED_CYCLE_SCANS, 'within the documented worst-case latency');
    assert.match(changes[0].filePath, /session-599\.jsonl$/);
  });
});

describe('fs-watcher watch budget: a watch-limit failure is one episode, not one line per dir', () => {
  it('ENOSPC after 3 attaches reports exactly one line with the fallback count, then attaches stop', async () => {
    const dir = buildProjectsFixture('enospc', 20);
    const { calls, watch } = installFakeWatch({ projectRoot: dir, failAfter: 3, code: 'ENOSPC' });
    const w = track(new JsonlWatcher({
      projectsDir: dir, watch, maxWatches: 256, watchLimitBackoffMs: 60_000,
      scanBudgetMs: Number.POSITIVE_INFINITY,
    }));
    const errors = [];
    w.on('error', (e) => errors.push(e));

    await w._scanAndWatchAsync();

    assert.equal(errors.length, 1, 'exactly one report for the whole episode (main: one per failed dir)');
    assert.match(
      errors[0].message,
      /^watch limit reached \(ENOSPC\): 17 directories fall back to polling scan; watching 3$/,
    );
    assert.equal(calls.project, 4, 'three attaches succeed, the fourth fails, and no further attach is attempted');
    assert.equal(w.watchedDirsSnapshot().length, 3);
    assert.equal(w.getKnownFiles().size, 20, 'every dir is still walked/indexed after the episode opens');
  });

  it('EMFILE (the macOS async broadcast) takes the same once-per-episode path', async () => {
    const dir = buildProjectsFixture('emfile', 10);
    const { calls, watch } = installFakeWatch({ projectRoot: dir, failAfter: 1, code: 'EMFILE' });
    const w = track(new JsonlWatcher({ projectsDir: dir, watch, scanBudgetMs: Number.POSITIVE_INFINITY }));
    const errors = [];
    w.on('error', (e) => errors.push(e));

    await w._scanAndWatchAsync();

    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /watch limit reached \(EMFILE\): 9 directories fall back to polling scan; watching 1/);
    assert.equal(calls.project, 2);
  });

  it('a non-limit attach error still reports per dir and schedules its own reattach (unchanged path)', async () => {
    const dir = buildProjectsFixture('other-error', 4);
    const { handles, watch } = installFakeWatch({ projectRoot: dir, failAfter: 0, code: 'ENOENT' });
    const w = track(new JsonlWatcher({ projectsDir: dir, watch, scanBudgetMs: Number.POSITIVE_INFINITY }));
    const errors = [];
    w.on('error', (e) => errors.push(e));

    await w._scanAndWatchAsync();
    await flushAsync(); // the last attach's nextTick error lands after the scan promise resolves

    assert.equal(errors.length, 4, 'a non-limit error is still reported for each dir (unchanged path)');
    for (const error of errors) assert.equal(error.code, 'ENOENT');
    assert.equal(handles.filter((h) => h.dir.startsWith(`${dir}${path.sep}`)).length, 4, 'no attach is suspended by a non-limit error');
    assert.ok(!w.watchLimitSnapshot(), 'a non-limit error opens no watch-limit episode');
  });

  it('an ENOSPC on the ROOT watch (a root with no watchPlan) is one episode line, and the dead root handle is dropped', async () => {
    const dir = buildProjectsFixture('root-enospc', 4);
    const { handles, watch } = installFakeWatch({ projectRoot: dir });
    const w = track(new JsonlWatcher({ projectsDir: dir, watch, scanBudgetMs: Number.POSITIVE_INFINITY }));
    const errors = [];
    w.on('error', (e) => errors.push(e));

    await w._scanAndWatchAsync();
    const root = w._roots[0];
    assert.ok(root && root.canonical, 'the root was canonicalized');
    const rootHandle = handles.find((h) => h.dir === root.canonical);
    assert.ok(rootHandle, 'the root watch was attached');

    // The root path has no `watchPlan`, so _noteWatchLimit must fall back to `watching + 1` and still
    // produce ONE line, drop the dead handle (so a later pass may re-attach) and schedule no timer.
    rootHandle.emit('error', Object.assign(new Error('ENOSPC: watch limit'), { code: 'ENOSPC' }));
    assert.equal(errors.length, 1, 'one line for the root episode');
    assert.match(errors[0].message, /^watch limit reached \(ENOSPC\): 1 directories fall back to polling scan; watching 4$/);
    assert.equal(w.watchLimitSnapshot().code, 'ENOSPC');
    assert.equal(rootHandle.closes, 1, 'the dead root handle is closed');
    assert.ok(!w._rootWatch.handles.has(root), 'the dead root handle is not kept in the map');

    // A second failure in the same episode stays silent.
    rootHandle.emit('error', Object.assign(new Error('ENOSPC: watch limit'), { code: 'ENOSPC' }));
    assert.equal(errors.length, 1, 'the same episode reports once');
    assert.equal(w.watchLimitSnapshot().failures, 2, '...but the failure is still counted');
    w.stop();
  });

  it('the episode ends after a probe survives a pass, so a later exhaustion is reported as a new episode', async () => {
    const dir = buildProjectsFixture('recover', 6);
    let failing = true;
    const { handles, watch } = installFakeWatch({ projectRoot: dir, shouldFail: () => failing });
    const w = track(new JsonlWatcher({
      projectsDir: dir, watch, watchLimitBackoffMs: 0, scanBudgetMs: Number.POSITIVE_INFINITY,
    }));
    const errors = [];
    w.on('error', (e) => errors.push(e));

    await w._scanAndWatchAsync();
    await flushAsync();
    // Backoff 0 means the suspension never bites, so every dir attempts an attach and fails: 6
    // failures, still exactly ONE reported line (the rest are counted silently) — the C3 claim
    // under the worst case, a fault on every single attach.
    assert.equal(errors.length, 1, 'the first exhaustion is reported once');
    assert.equal(w.watchLimitSnapshot().failures, 6, 'every failed attach in the pass is counted silently');
    assert.equal(w.watchedDirsSnapshot().length, 0, 'no failed dir is left claimed as watched');

    // The OS limit comes back: this pass probes (backoff 0), the probe survives the pass...
    failing = false;
    await w._scanAndWatchAsync();
    assert.equal(w.watchedDirsSnapshot().length, 6, 'all dirs are attached again');
    assert.equal(w.watchLimitSnapshot().probing, true, 'the surviving probe is recorded');
    // ...and the pass AFTER the probe ends the episode.
    await w._scanAndWatchAsync();
    assert.equal(w.watchLimitSnapshot(), null, 'a surviving probe pass ends the episode');

    // A later exhaustion is a NEW episode and is reported again (through the root handle here, so the
    // already-attached per-dir watches need not be torn down to force an attach).
    const rootHandle = handles.find((h) => h.dir === w._roots[0].canonical);
    rootHandle.emit('error', Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    assert.equal(w.watchLimitSnapshot().code, 'ENOSPC', 'a new episode is open');
    assert.equal(errors.length, 2, 'the new episode is reported (once)');
    w.stop();
  });
});

describe('fs-watcher watch budget: no handle leaks', () => {
  it('a project dir that disappears has its handle closed by the next scan', async () => {
    const dir = buildProjectsFixture('removed', 4);
    const gone = path.join(dir, 'project-2');
    const { handles, watch } = installFakeWatch({ projectRoot: dir });
    const w = track(new JsonlWatcher({ projectsDir: dir, watch, scanBudgetMs: Number.POSITIVE_INFINITY }));

    await w._scanAndWatchAsync();
    assert.equal(w.watchedDirsSnapshot().length, 4);
    const goneHandle = handles.find((h) => h.dir === gone);
    assert.ok(goneHandle, 'the dir was watched before it disappeared');

    fs.rmSync(gone, { recursive: true, force: true });
    await w._scanAndWatchAsync();

    assert.equal(goneHandle.closes, 1, 'the removed dir handle must be closed, not leaked');
    assert.equal(w.watchedDirsSnapshot().length, 3);
    assert.ok(!w.watchedDirsSnapshot().includes(gone));
  });

  it('a watch that errors asynchronously (child exit shape) closes its handle, drops the key and reattaches', async (t) => {
    // Real setTimeout is mocked so the REATTACH_DELAY_MS timer can be fired deterministically (no
    // real 5 s timer outlives the test); process.nextTick/setImmediate are untouched, so the fake
    // watch still delivers errors the way lib/watch-worker-client.js does.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const dir = buildProjectsFixture('async-error', 2);
      const { handles, watch } = installFakeWatch({ projectRoot: dir });
      const w = track(new JsonlWatcher({ projectsDir: dir, watch, scanBudgetMs: Number.POSITIVE_INFINITY }));
      const errors = [];
      w.on('error', (e) => errors.push(e));

      await w._scanAndWatchAsync();
      const target = path.join(dir, 'project-0');
      const handle = handles.find((h) => h.dir === target);
      assert.ok(handle);
      assert.equal(w.watchedDirsSnapshot().length, 2);

      // WATCH_WORKER_EXIT: no .syncAttach, so the per-dir reattach path runs (5 s timer).
      handle.emit('error', Object.assign(new Error('watch worker WATCH_WORKER_EXIT'), { code: 'WATCH_WORKER_EXIT' }));
      assert.equal(handle.closes, 1, 'the errored handle is closed, not leaked');
      assert.ok(!w._watchers.has('project-0'), 'the key is dropped so the reattach can re-add it');
      // A non-limit error on the reattachable path is not surfaced per dir (pre-existing shape):
      // it re-attaches silently after REATTACH_DELAY_MS. Assert that, so a future change to make it
      // noisy has to update this test deliberately.
      assert.equal(errors.length, 0, 'the reattachable path stays silent (no per-dir emit)');
      assert.equal(w.watchLimitSnapshot(), null, 'no watch-limit episode is opened');

      // Fire the reattach timer: the dir is attached again through the normal path.
      t.mock.timers.tick(5000);
      for (let i = 0; i < 200 && !w._watchers.has('project-0'); i += 1) await flushAsync();
      assert.ok(w._watchers.has('project-0'), 'the reattach timer re-attached the dir');
      assert.equal(w.watchedDirsSnapshot().length, 2);
      w.stop();
    } finally {
      t.mock.timers.reset();
    }
  });
});
