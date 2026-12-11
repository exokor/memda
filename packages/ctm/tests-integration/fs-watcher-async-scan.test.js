'use strict';
/**
 * fs-watcher async scan + budget.
 *
 * The async-scan flag
 * (CTM_FSWATCHER_ASYNC_SCAN) and its synchronous twin (_scanAndWatchSync) are retired —
 * the async tick is now the ONLY scan implementation, reached unconditionally by both the
 * 60s interval and start()'s initial pass. The tests below drop the
 * sync-vs-async comparisons (there is no more "vs"); the flag-dispatch test is replaced
 * by one asserting the flag/twin are gone and the single path is always used.
 *
 * No sync fs call remains anywhere in _scanAndWatch's call graph.
 * A 2s-slow injected readdir keeps the event loop free on the async path.
 * A full scan from a cold start finds every fixture dir/file; budget-abort
 *        converges within 3 continuation cycles.
 * The sync twin and its flag are gone; _scanAndWatch always returns a promise.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const fsWatcherPath = require.resolve('../lib/fs-watcher');
const { JsonlWatcher } = require('../lib/fs-watcher');
const { waitFor } = require('../../../tools/wait-for');

let rootTmp;
const watchers = [];

function makeTmpDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function track(w) { watchers.push(w); return w; }

describe('fs-watcher async scan', () => {
  before(() => { rootTmp = makeTmpDir('fs-watcher-async-'); });
  after(() => {
    for (const w of watchers.splice(0)) { try { w.stop(); } catch {} }
    try { fs.rmSync(rootTmp, { recursive: true, force: true }); } catch {}
  });

  describe('no sync fs call in the (only) async call graph', () => {
    it('the async scan block (post the async-scan banner, pre _sessionIdFor) contains no readdirSync/lstatSync/realpathSync/statSync', () => {
      const source = require('../tests/helpers/source-slice').readLogicalSource(fsWatcherPath);
      const startMarker = '── Async scan tick';
      const endMarker = '_sessionIdFor(root, filePath) {';
      const startIdx = source.indexOf(startMarker);
      const endIdx = source.indexOf(endMarker, startIdx);
      assert.ok(startIdx > 0, 'expected the async-scan banner comment to exist');
      assert.ok(endIdx > startIdx, 'expected _sessionIdFor to follow the async-scan block');
      const asyncBlock = source.slice(startIdx, endIdx);
      assert.ok(/_scanAndWatchAsync|_scanTickSteps|_attachWalkStepsAsync/.test(asyncBlock));
      const forbidden = asyncBlock.match(/\breaddirSync\b|\blstatSync\b|\brealpathSync\b|\bstatSync\b/g);
      assert.equal(forbidden, null, `sync fs call(s) found in async call graph: ${JSON.stringify(forbidden)}`);
    });

    it('the sync scan twin (_scanAndWatchSync) no longer exists anywhere in the file', () => {
      const source = require('../tests/helpers/source-slice').readLogicalSource(fsWatcherPath);
      assert.doesNotMatch(source, /_scanAndWatchSync\s*\(/, 'the sync twin must be fully retired, including its own definition');
    });
  });

  describe('cold-start completeness + budget-abort convergence', () => {
    function buildProjectsFixture(base, count) {
      const dir = path.join(base, 'claude-projects');
      for (let i = 0; i < count; i += 1) {
        const projectDir = path.join(dir, `project-${i}`);
        fs.mkdirSync(projectDir, { recursive: true });
        fs.writeFileSync(path.join(projectDir, `session-${i}.jsonl`), '{"type":"session_meta"}\n');
      }
      return dir;
    }

    // This block asserts the SCAN's completeness and budget convergence, so it injects the OS
    // handle seam (JsonlWatcher's `watch` option — the same seam the stop() handle-close contract uses) instead of letting
    // the real watch client attach handles. With real handles the scan is NOT the only async
    // walker of its own tree: an fs.watch event runs the root-dir watch's `handleChild` drain
    // (`_ensureWatchedDirAsync`, fire-and-forget), which walks a project dir OUTSIDE the pump.
    // That drain's readdir charges the mocked scan clock (100 ms per fixture dir), so a charge
    // can land inside the pump's 40-event-loop-turn metadata hold; the hold's
    // `Date.now() === heldAt` check then fails, and that throw is swallowed by the walk's own
    // per-file `catch` ("file may be deleted between readdir and stat") — the fixture file is
    // silently never indexed. A watch/attach error mid-scan is the sibling shape: it aborts the
    // rest of the dir loop, so the tick ends with 5 of 6 dirs attached and no continuation.
    // Both are the recorded flake (a deflake run: `all 6 real session files are known` with 3 of 6,
    // and `all 6 project dirs eventually attached` 5 !== 6). Injecting a no-op watcher removes the
    // second walker; the scan/attach
    // path under test is unchanged.
    function noopWatch() {
      return () => ({ closed: false, close() { this.closed = true; }, on() { return this; } });
    }

    it('a cold-start async scan finds every fixture project dir and known file', async () => {
      const base = path.join(rootTmp, 'ac1c-cold');
      const dir = buildProjectsFixture(base, 6);

      // Completeness, not the budget (the budget-abort cases below own that): the default 250 ms wall-clock
      // budget can expire after one directory on a loaded host and leave the rest to a continuation tick,
      // so this pass runs with the budget's disabling value and one tick must see every directory.
      const w = track(new JsonlWatcher({
        projectsDir: dir, scanBudgetMs: Number.POSITIVE_INFINITY, watch: noopWatch(),
      }));
      await w._scanAndWatchAsync();
      assert.equal(w._scanContinuationGen, null, 'one unbudgeted tick finishes the whole scan');

      const dirs = w.watchedDirsSnapshot().sort();
      assert.equal(dirs.length, 6, 'every project dir must be attached');
      const files = [...w.getKnownFiles().keys()].sort();
      assert.equal(files.length, 6, 'every session file must be known');
    });

    async function runBudgetFixture(t, { delayedMetadata = false } = {}) {
      const base = path.join(rootTmp, delayedMetadata ? 'ac1c-budget-metadata' : 'ac1c-budget');
      const dir = buildProjectsFixture(base, 6);
      const projectDirs = new Set(
        Array.from({ length: 6 }, (_, i) => path.join(dir, `project-${i}`)),
      );
      const fixtureFiles = new Set(
        Array.from(projectDirs, (projectDir, i) => path.join(projectDir, `session-${i}.jsonl`)),
      );

      // Charge only completed owned directory reads. Advancing fake time while unrelated
      // real metadata I/O is pending charges host scheduling to the production scan budget.
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      const realReaddirPromise = fs.promises.readdir;
      const realLstatPromise = fs.promises.lstat;
      let chargedReads = 0;
      let heldMetadata = 0;
      const holdViolations = [];
      fs.promises.readdir = async function (p, ...rest) {
        const entries = await realReaddirPromise.call(fs.promises, p, ...rest);
        if (projectDirs.has(p)) { chargedReads += 1; t.mock.timers.tick(100); }
        return entries;
      };
      fs.promises.lstat = async function (p, ...rest) {
        const result = await realLstatPromise.call(fs.promises, p, ...rest);
        if (delayedMetadata && fixtureFiles.has(p)) {
          const heldAt = Date.now();
          for (let turn = 0; turn < 40; turn += 1) {
            await new Promise((resolve) => setImmediate(resolve));
            // RECORDED, not thrown: a throw from inside this mock is swallowed by the scan
            // walk's own per-file `catch` ("file may be deleted between readdir and stat"),
            // which turns a real invariant breach into a silently missing fixture file.
            // The body asserts the record below, so the breach is reported as itself.
            if (Date.now() !== heldAt) { holdViolations.push({ file: p, heldAt, now: Date.now(), turn }); break; }
          }
          heldMetadata += 1;
        }
        return result;
      };
      const w = track(new JsonlWatcher({
        projectsDir: dir,
        scanBudgetMs: 250,
        scanContinuationJitterMs: [15, 30],
        watch: noopWatch(), // see the banner above: the pump must be the tree's only async walker
      }));
      const realScan = w._scanAndWatchAsync;
      const scanPromises = [];
      const watcherErrors = [];
      w.on('error', (error) => watcherErrors.push(error));
      w._scanAndWatchAsync = function (...args) {
        const promise = realScan.apply(this, args);
        scanPromises.push(promise);
        return promise;
      };
      try {
        await w._scanAndWatchAsync();
        let maxCycles = w._scanContinuationCycles || 0;
        while (w._scanContinuationGen) {
          assert.ok(scanPromises.length < 8, 'bounded scan invocation count guards fixture convergence');
          const previousCount = scanPromises.length;
          // The previous slice is complete; only its actual scheduled continuation may start.
          t.mock.timers.tick(30);
          assert.equal(scanPromises.length, previousCount + 1, 'scheduled continuation invokes the actual scan');
          await scanPromises[previousCount];
          maxCycles = Math.max(maxCycles, w._scanContinuationCycles || 0);
        }

        assert.equal(w.watchedDirsSnapshot().length, 6, 'all 6 project dirs eventually attached');
        assert.deepEqual(w.watchedDirsSnapshot().sort(), [...projectDirs].sort());
        assert.deepEqual([...w.getKnownFiles().keys()].sort(), [...fixtureFiles].sort(), 'all 6 real session files are known');
        assert.equal(chargedReads, 6, 'each real project-directory read charges exactly 100ms');
        assert.equal(heldMetadata, delayedMetadata ? 6 : 0);
        assert.deepEqual(holdViolations, [], 'nothing outside the pump may charge the mocked scan clock during a metadata hold');
        assert.equal(w._scanTickInFlight, false, 'the final actual slice completed');
        assert.equal(w._attaching.size, 0, 'every attach walk settled before the scan is asserted complete');
        assert.equal(w._scanContinuationGen, null, 'the production continuation generator finished');
        assert.equal(watcherErrors.length, 0);
        assert.ok(maxCycles <= 3, `expected convergence within 3 continuation cycles, observed at least ${maxCycles}`);
      } finally {
        w.stop();
        try {
          const settled = await Promise.allSettled(scanPromises);
          // A slice already inside an attach walk may finish attaching after the first stop.
          w.stop();
          const rejected = settled.filter((result) => result.status === 'rejected').map((result) => result.reason);
          if (rejected.length) throw new AggregateError(rejected, 'owned scan invocation failed');
          if (watcherErrors.length) throw new AggregateError(watcherErrors, 'owned watcher reported errors');
        } finally {
          w._scanAndWatchAsync = realScan;
          fs.promises.readdir = realReaddirPromise;
          fs.promises.lstat = realLstatPromise;
          t.mock.timers.reset();
        }
      }
    }

    it('budget-abort: a 250ms budget with 100ms-slow per-directory reads converges to the full watch set within 3 continuation cycles', async (t) => {
      await runBudgetFixture(t);
    });

    it('budget-abort convergence keeps fake time fixed while real file metadata is held for 40 event-loop turns', async (t) => {
      await runBudgetFixture(t, { delayedMetadata: true });
    });
  });

  describe('the flag/twin are gone; the single path is always used', () => {
    it('CTM_FSWATCHER_ASYNC_SCAN has no effect (the flag does not exist)', () => {
      const source = require('../tests/helpers/source-slice').readLogicalSource(fsWatcherPath);
      assert.doesNotMatch(source, /CTM_FSWATCHER_ASYNC_SCAN/, 'the flag must not be read anywhere in fs-watcher.js');
    });

    it('_scanAndWatch() always returns a promise (the async path), regardless of env', () => {
      const prev = process.env.CTM_FSWATCHER_ASYNC_SCAN;
      process.env.CTM_FSWATCHER_ASYNC_SCAN = '0'; // legacy value, must now have zero effect
      try {
        const dir = path.join(rootTmp, 'ac1d-always-async');
        fs.mkdirSync(dir, { recursive: true });
        const w = track(new JsonlWatcher({ projectsDir: dir }));
        const result = w._scanAndWatch();
        assert.ok(result && typeof result.then === 'function', '_scanAndWatch must always return a promise');
        return result;
      } finally {
        if (prev === undefined) delete process.env.CTM_FSWATCHER_ASYNC_SCAN;
        else process.env.CTM_FSWATCHER_ASYNC_SCAN = prev;
      }
    });

    // start() used to flip _initialScanDone when the FIRST budgeted slice returned, so every project
    // dir a later continuation slice reached announced its pre-existing transcripts as file-new (one
    // durable upsertSession each, a QUEUE_FULL storm). The indexing pass must stay silent across every
    // slice, and still announce a file that appears after it.
    it('a start() walk split across continuation slices announces no pre-existing file, then announces a new one', async () => {
      const dir = path.join(rootTmp, 'ac1d-sliced-silent', 'claude-projects');
      for (let i = 0; i < 6; i += 1) {
        fs.mkdirSync(path.join(dir, `project-${i}`), { recursive: true });
        fs.writeFileSync(path.join(dir, `project-${i}`, `session-${i}.jsonl`), '{"type":"session_meta"}\n');
      }
      const watch = () => ({ closed: false, close() { this.closed = true; }, on() { return this; } });
      // A 1 ms budget against a 5 ms project-dir read: every directory overruns the slice, so the
      // first walk is guaranteed to span several continuation slices.
      const realReaddir = fs.promises.readdir;
      fs.promises.readdir = async function (p, ...rest) {
        const entries = await realReaddir.call(fs.promises, p, ...rest);
        if (String(p).startsWith(dir + path.sep)) await new Promise((r) => setTimeout(r, 5));
        return entries;
      };
      try {
        const w = track(new JsonlWatcher({ projectsDir: dir, scanBudgetMs: 1, scanContinuationJitterMs: [1, 2], watch }));
        let slices = 0;
        const realScan = w._scanAndWatchAsync;
        w._scanAndWatchAsync = function (...args) { slices += 1; return realScan.apply(this, args); };
        const announced = [];
        w.on('file-new', (e) => announced.push(e.filePath));
        w.start();
        await w._initialScanPromise;
        // The bug: the promise (and the silent-indexing flag) used to settle after the FIRST slice, so
        // the directories later slices reached announced their pre-existing files.
        assert.equal(w._scanContinuationGen, null, 'the promise resolves only once the whole first walk finished');
        assert.ok(slices > 1, `the first walk spanned several slices (observed ${slices})`);
        assert.deepEqual(announced, [], 'no pre-existing transcript is announced by the indexing pass');
        assert.equal(w.watchedDirsSnapshot().length, 6, 'every project dir was attached');
        assert.equal(w._initialScanDone, true);

        const fresh = path.join(dir, 'project-new', 'session-new.jsonl');
        fs.mkdirSync(path.dirname(fresh), { recursive: true });
        fs.writeFileSync(fresh, '{"type":"session_meta"}\n');
        // One fresh walk to completion; each pass yields to timers so a continuation slice already
        // scheduled can run (a call made while a slice is in flight returns at once).
        await w._scanAndWatchAsync(); // later slices continue on the watcher's own timers
        await waitFor(() => announced.includes(fresh), { label: 'file-new for the transcript created after the indexing pass' });
        assert.deepEqual(announced, [fresh], 'a transcript created after the indexing pass, in a new project dir, is announced');
      } finally {
        fs.promises.readdir = realReaddir;
      }
    });

    it("start()'s initial pass runs through _scanAndWatchAsync and exposes _initialScanPromise", async () => {
      const dir = path.join(rootTmp, 'ac1d-start-async');
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(dir, 'proj-a'), { recursive: true });
      const w = track(new JsonlWatcher({ projectsDir: dir }));
      w.start();
      assert.ok(w._initialScanPromise && typeof w._initialScanPromise.then === 'function');
      assert.equal(w._initialScanDone, false, 'must not be done synchronously right after start() returns');
      await w._initialScanPromise;
      assert.equal(w._initialScanDone, true);
      assert.ok(w.watchedDirsSnapshot().length >= 1, 'the initial scan must have attached the fixture project dir');
    });
  });

  /**
   * The stop() handle-close contract.
   *
   * The restart/shutdown doors exit the process, so they call
   * `stop({ closeHandles: false })`. Each `fs.watch().close()` blocks on the order of 100 ms on
   * macOS (libuv fsevents.c), and many attached handles can freeze the main loop for tens of seconds.
   * There is NO wall-clock assertion here: the mechanism asserted is
   * "zero close() calls", not a duration.
   */
  describe('stop() handle-close contract with fake fs.watch handles', () => {
    function buildThreeProjectFixture(name) {
      const dir = path.join(rootTmp, name);
      for (let i = 0; i < 3; i += 1) {
        const projectDir = path.join(dir, `project-${i}`);
        fs.mkdirSync(projectDir, { recursive: true });
        fs.writeFileSync(path.join(projectDir, `session-${i}.jsonl`), '{"type":"session_meta"}\n');
      }
      return dir;
    }

    // lib/fs-watcher.js calls fs.watch through the fs module object, so a mock on
    // that property intercepts every attach. `throwOnCloseAt` selects the handle
    // index (in creation order) whose close() throws, for case (c).
    function installFakeWatch(t, { throwOnCloseAt = -1 } = {}) {
      const handles = [];
      const listeners = [];
      // The owners no longer call the in-process fs.watch; the fake is injected through
      // JsonlWatcher's `watch` option (same (dir, options, listener) shape as the watch client).
      const watch = (dir, _options, listener) => {
        const index = handles.length;
        const handle = {
          closes: 0,
          close() {
            this.closes += 1;
            if (index === throwOnCloseAt) throw new Error(`fake close failure (${dir})`);
          },
          on() { return this; },
        };
        handles.push(handle);
        listeners.push({ dir, listener });
        return handle;
      };
      return { handles, listeners, watch };
    }

    it('(a) stop({ closeHandles: false }) closes nothing, still marks stopped, clears timers/maps, and late events emit nothing', async (t) => {
      const dir = buildThreeProjectFixture('ac1b-a');
      const { handles, listeners, watch } = installFakeWatch(t);
      const w = track(new JsonlWatcher({ projectsDir: dir, watch }));
      const events = [];
      for (const name of ['file-new', 'file-change', 'file-rename']) {
        w.on(name, (payload) => events.push({ name, payload }));
      }

      w.start();
      await w._initialScanPromise;

      assert.ok(handles.length >= 3, `expected >=3 fs.watch handles, saw ${handles.length}`);
      assert.ok(w._watchers.size >= 3, 'the scan must have attached the fixture project dirs');
      assert.ok(w._scanTimer, 'start() arms the scan timer');
      assert.ok(w._rescanTimer, 'start() arms the rescan timer');

      w.stop({ closeHandles: false });

      assert.equal(handles.reduce((n, h) => n + h.closes, 0), 0, 'closeHandles:false must not call close() on any handle');
      assert.equal(w._stopped, true, 'stop() must still mark the watcher stopped');
      assert.equal(w._watchers.size, 0, '_watchers must be cleared even when handles stay open');
      assert.equal(w._watchedDirs.size, 0, '_watchedDirs must be cleared even when handles stay open');
      assert.equal(w._scanTimer, null, 'scan timer must be cleared');
      assert.equal(w._rescanTimer, null, 'rescan timer must be cleared');
      assert.equal(w._debounceTimers.size, 0, 'debounce timers must be cleared');

      const eventsAtStop = events.length;
      const recorded = listeners.find((entry) => entry.dir.startsWith(dir)) || listeners[0];
      assert.ok(recorded, 'a fake handle listener must have been captured');
      recorded.listener('change', 'x.jsonl');
      assert.equal(events.length, eventsAtStop, 'late fs.watch events after stop() must emit nothing');
      assert.equal(w._debounceTimers.size, 0, 'late events must not arm a debounce timer');
    });

    it('(b) stop() with no argument closes every fake handle exactly once', async (t) => {
      const dir = buildThreeProjectFixture('ac1b-b');
      const { handles, watch } = installFakeWatch(t);
      const w = track(new JsonlWatcher({ projectsDir: dir, watch }));

      w.start();
      await w._initialScanPromise;

      assert.ok(handles.length >= 3, `expected >=3 fs.watch handles, saw ${handles.length}`);
      w.stop();

      for (const [i, handle] of handles.entries()) {
        assert.equal(handle.closes, 1, `handle ${i} must be closed exactly once`);
      }
      assert.equal(w._stopped, true);
      assert.equal(w._watchers.size, 0);
    });

    it('(c) a handle whose close() throws does not stop the others from being closed', async (t) => {
      const dir = buildThreeProjectFixture('ac1b-c');
      const { handles, watch } = installFakeWatch(t, { throwOnCloseAt: 1 });
      const closeErrors = [];
      t.mock.method(console, 'error', (...args) => { closeErrors.push(args); });
      const w = track(new JsonlWatcher({ projectsDir: dir, watch }));

      w.start();
      await w._initialScanPromise;

      assert.ok(handles.length >= 3, `expected >=3 fs.watch handles, saw ${handles.length}`);
      w.stop();

      for (const [i, handle] of handles.entries()) {
        assert.equal(handle.closes, 1, `handle ${i} must be closed exactly once even if a sibling throws`);
      }
      assert.equal(w._watchers.size, 0);
      assert.ok(
        closeErrors.some((args) => /^\[jsonl-watcher\] close error for /.test(String(args[0]))),
        'the throwing close() must be reported via console.error',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/session vs. the JSONL watcher's owner branch.
//
// The resurrecting writer (lib/session-delete-fence.js): _handleClaudeWatcherNew reads its owner
// on the MAIN-thread core connection -- still showing the pre-delete agent_sessions row while the
// owner-routed cascade is uncommitted -- and only then posts `upsertSession`, which lands BEHIND
// that delete on the same serialized db-owner worker queue and re-INSERTs the ctm_sessions row
// after the API already replied 200 {ok:true,deleted:false,transcriptsKept:3}. The route's
// mark+post and the watcher's check+post are each one synchronous block on this thread, so the
// fence is what keeps the row deleted. This harness composes the real handler out of the logical
// server source ONCE per file (3.3 MB) and reuses it for every fixture.
let _watcherNewSource;
function watcherNewFunction() {
  if (!_watcherNewSource) {
    const { extractFunctionSource, readLogicalSource } = require('../tests/helpers/source-slice');
    _watcherNewSource = extractFunctionSource(readLogicalSource(require('node:path').resolve(__dirname, '..', 'server.js')), '_handleClaudeWatcherNew').text;
    assert.equal(typeof _watcherNewSource, 'string');
  }
  return _watcherNewSource;
}

// Dependency allow-list: new Function(...Object.keys(deps), body) resolves the handler's free
// identifiers only through these params -- exactly the set the handler references (verified by AST).
function claudeWatcherFixture({ claimed = '', candidates = 1, isSessionDeleting = null } = {}) {
  const sessions = new Map();
  for (let i = 0; i < candidates; i += 1) sessions.set(`ctm-${i}`, { id: `ctm-${i}`, cmd: 'claude', cwd: '/work',
    createdAt: 1000 + i * 10, ptyProcess: {}, _providerId: 'claude', _claudeSessionId: '', _providerResumeId: '', _launchPlanGeneration: 1 });
  const event = { provider: 'claude', filePath: '/projects/entry/agent.jsonl', projectDir: '/projects/entry', projectEntry: 'entry',
    sessionId: 'agent', size: 10, birthtimeMs: 1010, mtimeMs: 2000 };
  const parsed = { cwd: '/work', fileSize: 10, modifiedAt: '1970-01-01T00:00:02.000Z', title: 'Provider title',
    firstMessage: 'First prompt', agent: 'claude', modelId: 'model-id', gitBranch: 'main', slug: 'slug', userMsgCount: 7 };
  const stat = (exists, state, size) => ({ exists, state, size, mtimeMs: 2000, birthtimeMs: 1010 });
  const prepared = { filePath: event.filePath, projectPath: '/work', parsed, observation: {
    available: true, live: stat(true, 'plain', 10), bak: { path: `${event.filePath}.bak`, ...stat(true, 'plain', 4) },
    fileSize: 14, compactBakSize: 4, modifiedAt: parsed.modifiedAt, verifiedCandidateIds: [], predecessorAgentId: null,
  } };
  const calls = { observations: [], upserts: [], startup: [], broadcasts: [], diagnostics: [], seeds: [], stream: [] };
  const agentOwners = new Map(claimed ? [['agent', claimed]] : []);
  const deps = {
    sessions, getSession: (id) => sessions.get(id), os: { hostname: () => 'host' }, HOSTNAME: 'host',
    console: { log() {}, error() {}, warn() {} }, _sessionStream: { linkSession: (...args) => calls.stream.push(args) },
    _claudeWatcherMetadataTokens: new Map(), _serverCompactBakSizeCache: { seed: (stats) => calls.seeds.push(stats) },
    detectAgentType: (cmd) => cmd === 'claude' ? 'claude' : cmd, encodeClaudeProjectEntry: () => 'entry',
    dbModule: {
      getDomainDb: () => ({ prepare: () => ({ get: (agentId) => agentOwners.has(agentId)
        ? { agent_session_id: agentId, ctm_session_id: agentOwners.get(agentId) } : null }) }),
      upsertSession: async (...args) => { calls.upserts.push(args); agentOwners.set(args[1].agentSessionId, args[0]); },
      updateStartupTaskClaudeSession: async (...args) => { calls.startup.push(args); },
    },
    isTombstoned: () => false, // Every harness case is a never-deleted session
    isSessionDeleting: isSessionDeleting || (() => false), // in-flight DELETE fence
    _mainTranscriptReads: { observeClaudeWatcher: async (input) => { calls.observations.push(input); return prepared; } },
    clearTimeout: () => {}, broadcastToAll: (msg) => calls.broadcasts.push(msg),
    recordSessionDiagnostic: (...args) => calls.diagnostics.push(args),
  };
  return { calls, runNew: () => new Function(...Object.keys(deps), `${watcherNewFunction()}\nreturn _handleClaudeWatcherNew;`)(...Object.values(deps))(event) };
}

describe('the JSONL watcher does not re-upsert a row whose DELETE is in flight', () => {
  it('skips the owner and create upserts while the fence is set, and leaves them alone otherwise', async () => {
    const fenced = claudeWatcherFixture({ claimed: 'owner', candidates: 0, isSessionDeleting: (id) => id === 'owner' });
    await fenced.runNew();
    assert.equal(fenced.calls.upserts.length, 0, 'a row with a DELETE in flight must not be re-upserted');
    // Control (same fixture, no fence): the owner link + metadata writes still land, so the guard
    // above is not a blanket skip of the owner branch.
    const open = claudeWatcherFixture({ claimed: 'owner', candidates: 0 });
    await open.runNew();
    assert.equal(open.calls.upserts.length, 2, 'without a delete in flight the owner writes still land');
    // A fence on an unrelated id does not silence this row.
    const other = claudeWatcherFixture({ claimed: 'owner', candidates: 0, isSessionDeleting: (id) => id === 'someone-else' });
    await other.runNew();
    assert.equal(other.calls.upserts.length, 2, 'a fence on another id leaves this row alone');
    // The CREATE branch is the same function's other re-insert path (targetId falls back to the
    // event's sessionId when the agent has no owner row) and its tombstone read is a
    // main-thread snapshot too, so the fence must cover it as well.
    const create = claudeWatcherFixture({ candidates: 0, isSessionDeleting: (id) => id === 'agent' });
    await create.runNew();
    assert.equal(create.calls.upserts.length, 0, 'the create branch must not insert over an in-flight delete');
    const createOpen = claudeWatcherFixture({ candidates: 0 });
    await createOpen.runNew();
    assert.equal(createOpen.calls.upserts.length, 1, 'without a delete in flight the create path still claims the row');
  });
});
