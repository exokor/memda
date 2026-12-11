'use strict';
const S = require('../state');
const functions1 = require('../parts/01-functions');
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
// The ONE Claude projects-root resolver (lib/resume-cwd.js), so the watcher's default root
// honors CLAUDE_CONFIG_DIR exactly as the spawned claude child and the boot backfill do.
const { resolveClaudeProjectsRoot } = require('../../resume-cwd');
const DEBOUNCE_MS = 500;
const REATTACH_DELAY_MS = 5000;
const RESCAN_MS = 1000;
const DEFAULT_DATED_LEAF_DIRS = 3;
const DATED_DIR_CACHE_MIN_AGE_MS = 1000;





{ const __split_t = require('../../perf-tracker'); S.namedInterval = __split_t.namedInterval; S.runSync = __split_t.runSync; S.wrap = __split_t.wrap; }
S.envFlags = require('../../env-flags');
{ const __split_t = require('@memda/shared/owner-write-safety'); S.isWritableOnlyByOwner = __split_t.isWritableOnlyByOwner; }
{ const __split_t = require('../../fs-watcher-root-watch'); S.createRootWatch = __split_t.createRootWatch; }
{ const __split_t = require('../../watch-worker-client'); S.getDefaultWatchClient = __split_t.getDefaultWatchClient; }
{ const __split_t = require('@memda/shared/platform/fs-path'); S.homeDir = __split_t.homeDir; }
// The bounded per-directory watch budget + its ENOSPC/EMFILE episode state
// (lib/fs-watcher-watch-budget.js). Pure helpers, so the scan/attach wiring below stays small.
{ const __split_t = require('../../fs-watcher-watch-budget');
  S.selectWatchSet = __split_t.selectWatchSet;
  S.isWatchLimitError = __split_t.isWatchLimitError;
  S.createWatchLimitEpisode = __split_t.createWatchLimitEpisode;
  S.WATCH_BUDGET_DEFAULTS = {
    maxWatches: __split_t.DEFAULT_MAX_WATCHES,
    activeWindowMs: __split_t.DEFAULT_ACTIVE_WINDOW_MS,
    watchLimitBackoffMs: __split_t.DEFAULT_WATCH_LIMIT_BACKOFF_MS,
  }; }

// The 60s
// scan tick and the attach/reattach directory walk ran completely unwrapped, so the
// event-loop-lag detector could never name them — they landed as `(unknown)`. Flag
// default ON in source (repo convention); flag-off preserves the old bare setInterval
// / bare walk exactly, byte-identical.
S.MAINLOOP_JOB_SPANS_ENABLED = S.envFlags.boolFlag('CTM_MAINLOOP_JOB_SPANS', true);

// The 60s scan tick's tree walk (readdirSync/lstatSync/realpathSync over
// ~/.claude/projects and the CloudStorage-backed ~/.codex/sessions dated tree) can block on a
// sleeping sync syscall on a
// File-Provider volume reads as loop-blocked, CPU-idle. Converted the whole
// tick to fs.promises with a wall-clock budget + continuation, same pattern as this
// file's own `_rescanTimer` lane (line ~271).
//
// The flag that selected between the async tick and a
// synchronous twin (`_scanAndWatchSync`), and that twin itself, are retired — the 60s
// interval and start()'s initial pass now both always run the async tick
// (`_scanAndWatchAsync`, see the banner further down). That flag no longer has a live
// read anywhere in this file.

// `process.env.HOME` is unset on Windows, and `path.join(undefined, …)` THROWS at module
// load — the file never reached its own exports. homeDir() is the seam's os.homedir(), the same
// answer on POSIX. The folder encoder below is unchanged: only the root changes.
//
// This module-load constant is the
// historical home-only default and stays for back-compat (windows-agent-hooks.test.js reads it).
// The watcher's ACTUAL default (see the constructor) is resolveClaudeProjectsRoot(), which is
// evaluated at CONSTRUCTION time so it honors CLAUDE_CONFIG_DIR — the dir the spawned `claude`
// child writes transcripts under — instead of only at module load.
S.DEFAULT_CLAUDE_PROJECTS_DIR = path.join(S.homeDir(), '.claude', 'projects');



S.DEFAULT_RESCAN_DIRS_PER_TICK = Math.max(1, Number(process.env.CTM_JSONL_RESCAN_DIRS_PER_TICK || 4));

// Per-tick wall-clock budget for the async scan. Exceeding it aborts the
// remainder of the tick and reschedules a continuation (jittered, so many watcher
// instances in one process don't all wake in lockstep).
S.DEFAULT_SCAN_BUDGET_MS = Math.max(1, S.envFlags.intFlag('CTM_FSWATCHER_SCAN_BUDGET_MS', 250));
S.DEFAULT_SCAN_CONTINUATION_JITTER_MS = [250, 750];
// The per-directory watch budget (see lib/fs-watcher-watch-budget.js). The cap is what keeps
// the watch count O(1) in the project-dir count; the window is what keeps a long-dead dir out.
// Defaults live in the budget module so its unit tests and the watcher cannot drift.
S.DEFAULT_MAX_WATCHES = Math.max(1, S.envFlags.intFlag('CTM_FSWATCHER_MAX_WATCHES', S.WATCH_BUDGET_DEFAULTS.maxWatches));
S.DEFAULT_ACTIVE_WINDOW_MS = Math.max(0, S.envFlags.intFlag('CTM_FSWATCHER_ACTIVE_WINDOW_MS', S.WATCH_BUDGET_DEFAULTS.activeWindowMs));
// How long an ENOSPC episode suspends new per-dir attaches before the scan probes again.
S.DEFAULT_WATCH_LIMIT_BACKOFF_MS = Math.max(0, S.envFlags.intFlag('CTM_FSWATCHER_WATCH_LIMIT_BACKOFF_MS', S.WATCH_BUDGET_DEFAULTS.watchLimitBackoffMs));
// The steady-state unwatched-dir re-walk cadence. `UNWATCHED_CYCLE_SCANS` is the number of
// scans a full round-robin cycle may take (so an append to an existing file in an out-of-window dir
// is seen within that many scans, ≈20 min at the 60 s cadence), and `UNWATCHED_WALKS_MAX` caps how
// many dirs a single scan walks when the unwatched set is huge.
S.UNWATCHED_CYCLE_SCANS = Math.max(1, S.envFlags.intFlag('CTM_FSWATCHER_UNWATCHED_CYCLE_SCANS', 20));
S.UNWATCHED_WALKS_MAX = Math.max(1, S.envFlags.intFlag('CTM_FSWATCHER_UNWATCHED_WALKS_MAX', 256));
// Mtime-skip cache for the dated (~/.codex/sessions) tree. A cache entry
// younger than this is never trusted for a "nothing changed" skip — same-millisecond
// mtimes right after a write are indistinguishable from "unchanged" on coarser
// filesystems/clocks, and this file's own tests create-then-immediately-rescan.


S.JsonlWatcher = class JsonlWatcher extends EventEmitter {
  /**
   * Watches session-log directories for new/changed.jsonl files across
   * multiple provider roots:
   *   - 'projects' layout (Claude Code): <root>/<project-hash>/*.jsonl — one
   *     fs.watch per project sub-directory (the historical behavior).
   *   - 'dated' layout (Codex rollouts): <root>/YYYY/MM/DD/rollout-*.jsonl —
   *     only the newest `maxLeafDirs` day directories are watched (fd bound);
   *     day rollover is picked up by the 60s scan.
   *   - 'flat' layout (Memda transcripts): <root>/*.jsonl — the root itself
   *     is the single watched directory.
   *
   * Emits (all payloads carry `provider` = root name; 'claude' for the
   * default projects root):
   *   'file-new'    { provider, filePath, projectDir, projectEntry, sessionId, size, mtimeMs, birthtimeMs }
   *   'file-change' { provider, filePath, projectDir, projectEntry, sessionId, size, mtime }
   *   'file-rename' { provider, filePath, projectDir, projectEntry, sessionId, isBak }
   *   'error'       Error
   *
   * Per-root sessionId extraction: `sessionIdFromPath(filePath)` when given
   * (Codex rollout filenames embed the thread uuid), else the basename minus
   * `.jsonl(.bak)`. A file whose extractor returns a falsy id is ignored.
   *
   * Security invariants (ported from upstream claude-code-history-viewer
   * src-tauri/src/commands/watcher.rs, which hardened against a similar
   * attack surface) — applied PER ROOT:
   *   - A root is canonicalized at start(). A symlink is accepted only for an
   *     explicitly enrolled provider root whose target passes ownership and
   *     permission validation. Generic roots remain strict.
   *   - Sub-directories that are symlinks are skipped, not followed.
   *   - JSONL files that are symlinks are never treated as session files,
   *     so a malicious/stray symlink to /etc/passwd or similar cannot be
   *     indexed or fed into the parser.
   *   - Sub-directories whose canonical path escapes the canonical root
   *     (e.g. via a bind-mount or a symlink we failed to detect at the
   *     lstat level) are rejected.
   */
  constructor({
    // Evaluated per-construction (NOT the module-load constant) so CLAUDE_CONFIG_DIR set in
    // the process env — or in a test's before() — steers the claude root to `<CLAUDE_CONFIG_DIR>/projects`,
    // matching where the spawned claude child writes and where the boot backfill looks.
    projectsDir = resolveClaudeProjectsRoot(),
    rescanDirsPerTick = S.DEFAULT_RESCAN_DIRS_PER_TICK,
    extraRoots = [],
    scanBudgetMs = S.DEFAULT_SCAN_BUDGET_MS,
    scanContinuationJitterMs = S.DEFAULT_SCAN_CONTINUATION_JITTER_MS,
    watch = null,
    // Bounded per-directory watch budget (lib/fs-watcher-watch-budget.js). A dir outside the
    // window/cap is not watched but is still walked by the 60 s scan.
    maxWatches = S.DEFAULT_MAX_WATCHES,
    activeWindowMs = S.DEFAULT_ACTIVE_WINDOW_MS,
    // How long an ENOSPC/EMFILE episode suspends new attaches before one probe is retried.
    watchLimitBackoffMs = S.DEFAULT_WATCH_LIMIT_BACKOFF_MS,
  } = {}) {
    super();
    // Directory watchers are created in ONE worker thread
    // (./watch-worker-client.js); `watch` is the injection seam (tests needing a real fs.watch).
    this._watch = typeof watch === 'function' ? watch : S.getDefaultWatchClient().watch;
    // Watch-budget state (see the constants above).
    this._maxWatches = Math.max(1, Number(maxWatches) || S.DEFAULT_MAX_WATCHES);
    const windowMs = Number(activeWindowMs);
    this._activeWindowMs = Number.isFinite(windowMs) && windowMs >= 0 ? windowMs : S.DEFAULT_ACTIVE_WINDOW_MS;
    this._watchLimit = S.createWatchLimitEpisode({
      backoffMs: Number.isFinite(Number(watchLimitBackoffMs)) && Number(watchLimitBackoffMs) >= 0
        ? Number(watchLimitBackoffMs) : S.DEFAULT_WATCH_LIMIT_BACKOFF_MS,
    });
    this._rescanDirsPerTick = Math.max(1, Number(rescanDirsPerTick) || S.DEFAULT_RESCAN_DIRS_PER_TICK);
    this._rescanCursor = 0;
    // Steady state: dir mtime observed by the last walk (watchKey → mtimeMs) and the round-robin
    // cursor for the unwatched dirs whose mtime did not change. See _scanProjectsRootStepsAsync.
    this._walkedDirMtime = new Map();
    this._walkedKeysByRoot = new Map();
    this._unwatchedCursor = 0;
    // Async scan budget/continuation state. `_scanBudgetMs` is
    // test-overridable via the constructor so a test can force multi-cycle
    // convergence without waiting for a slow real fixture.
    this._scanBudgetMs = Math.max(1, Number(scanBudgetMs) || S.DEFAULT_SCAN_BUDGET_MS);
    const jitter = Array.isArray(scanContinuationJitterMs) && scanContinuationJitterMs.length === 2
      ? scanContinuationJitterMs.map((n) => Math.max(0, Number(n) || 0))
      : S.DEFAULT_SCAN_CONTINUATION_JITTER_MS;
    this._scanContinuationJitterMs = [Math.min(jitter[0], jitter[1]), Math.max(jitter[0], jitter[1])];
    this._scanContinuationGen = null;
    this._scanContinuationCycles = 0;
    this._scanTickInFlight = false;
    // Per-canonical-directory-path mtime cache for the dated-tree skip.
    this._datedDirCache = new Map();
    // Root descriptors. The claude projects root keeps its historical
    // semantics (and bare map keys) exactly; extra roots are additive.
    this._roots = [
      {
        name: 'claude',
        dir: projectsDir,
        layout: 'projects',
        projectEntry: null, // per-leaf: the project sub-dir entry name
        sessionIdFromPath: null,
        canonical: null,
        configuredPath: projectsDir,
        enrolled: false,
        allowRootSymlink: false,
        dev: 0,
        ino: 0,
        validationStatus: 'missing',
        refusalCode: '',
        lastEventAt: 0,
        lastReconciliationAt: 0,
        cursorLag: null,
      },
      ...(Array.isArray(extraRoots) ? extraRoots : []).map((r) => ({
        name: String(r.name || 'extra'),
        dir: r.dir,
        layout: r.layout === 'dated' ? 'dated' : r.layout === 'projects' ? 'projects' : 'flat',
        maxLeafDirs: Math.max(1, Number(r.maxLeafDirs) || DEFAULT_DATED_LEAF_DIRS),
        projectEntry: r.projectEntry || String(r.name || 'extra'),
        sessionIdFromPath: typeof r.sessionIdFromPath === 'function' ? r.sessionIdFromPath : null,
        canonical: null,
        configuredPath: r.configuredPath || r.dir,
        enrolled: r.enrolled === true,
        allowRootSymlink: r.allowRootSymlink === true,
        ensureDir: r.ensureDir === true, // a CTM-owned root its writer creates lazily (dsh): the scan tick mkdirs it
        dev: 0,
        ino: 0,
        validationStatus: r.validationStatus || 'missing',
        refusalCode: r.refusalCode || '',
        lastEventAt: 0,
        lastReconciliationAt: 0,
        cursorLag: null,
      })),
    ];
    this._watchers = new Map(); // watchKey → FSWatcher
    this._watchedDirs = new Map(); // watchKey → { dir, root, projectEntry }
    // Root-dir watch: one extra fs.watch per canonical root (./fs-watcher-root-watch.js).
    this._rootWatch = S.createRootWatch(this, { isInside: functions1.isInside, reattachDelayMs: REATTACH_DELAY_MS });
    // watchKeys entries with an attach in flight — reserved before the first await (see below).
    this._attaching = new Set();
    this._debounceTimers = new Map(); // filePath → timer
    this._knownFiles = new Map(); // filePath → { size, mtimeMs }
    this._refusalWarnings = new Set();
    this._stopped = false;
    this._scanTimer = null;
    // Becomes true once the FIRST WHOLE scan walk has finished (_finishInitialScan) -- not when the
    // first budgeted slice returns: a walk over a large history spans several jittered continuation
    // slices, and every directory a later slice reaches is still part of the silent indexing pass.
    // Until then the indexing pass is silent (no file-new events for already-existing files at
    // startup — emitting them would re-import the whole history on every restart, for every root).
    this._initialScanDone = false;
    this._resolveInitialScan = null;
    this._rescanTimer = null;
  }

  _warnRefusalOnce(kind, ref, message) {
    const key = `${kind}:${ref}`;
    if (this._refusalWarnings.has(key)) return false;
    this._refusalWarnings.add(key);
    console.warn(message);
    return true;
  }

  // Report an OS watch-limit failure (ENOSPC/EMFILE/ENFILE) ONCE PER EPISODE with the count of
  // dirs left to the polling scan, instead of the per-directory `emit('error')` the sync-attach
  // path used to do (one line + one reattach timer per failed attach; ~1.5k lines in ~50 s).
  // `root.watchPlan.candidates` is the last plan this root built (see _scanProjectsRootStepsAsync).
  _noteWatchLimit(error, root) {
    const firstOfEpisode = this._watchLimit.noteFailure(error);
    if (!firstOfEpisode) return false;
    const snapshot = this._watchLimit.snapshot();
    const watching = this._watchers.size;
    const planned = Number(root && root.watchPlan && root.watchPlan.candidates) || (watching + 1);
    const fallback = Math.max(1, planned - watching);
    this.emit('error', new Error(
      `watch limit reached (${snapshot.code}): ${fallback} directories fall back to polling scan; watching ${watching}`,
    ));
    return true;
  }

  // An episode ends only after a probe attach survived a whole pass with no failure — i.e. the
  // OS limit came back. A later exhaustion then opens (and reports) a NEW episode.
  _endWatchLimitEpisodeIfProbed() {
    const snapshot = this._watchLimit.snapshot();
    if (snapshot && snapshot.probing) this._watchLimit.noteSuccess();
  }

  // Close + forget per-dir watches this root owns that are no longer in the plan (a dir that
  // fell outside the window/cap, or one that disappeared). The projects layout had no such sweep,
  // so a removed project dir leaked its fs.watch handle until stop()/root detach.
  _evictUnplannedProjectWatches(root, desired) {
    for (const [watchKey, rec] of this._watchedDirs) {
      if (rec.root !== root || desired.has(watchKey)) continue;
      const watcher = this._watchers.get(watchKey);
      if (watcher) {
        try { watcher.close(); } catch { /* expected: the watcher may already be closed by its own 'error' handler */ }
      }
      this._watchers.delete(watchKey);
      this._watchedDirs.delete(watchKey);
    }
  }

  _refuseRootOnce(root) {
    // eslint-disable-next-line ctm/no-main-sync -- ledger:MT-JSONL-WATCHER-ROOT-CANONICALIZATION
    if (!root?.dir || !fs.existsSync(root.dir)) return;
    const canonicalTarget = root.canonicalPath || '';
    const code = root.refusalCode || 'uncanonicalized';
    const detail = code === 'root-symlink' && canonicalTarget
      ? `path is a symlink to canonical target ${canonicalTarget}`
      : `validation failed (${code})${canonicalTarget ? ` for canonical target ${canonicalTarget}` : ''}`;
    const message = `[jsonl-watcher] refusing to watch ${root.dir}: ${detail}`;
    const kind = `root-${code}`;
    if (this._warnRefusalOnce(kind, root.dir, message)) this.emit('error', new Error(message));
  }

  _detachRoot(root, previousCanonical = root.canonical) {
    this._rootWatch.close(root);
    for (const [watchKey, rec] of this._watchedDirs) {
      if (rec.root !== root) continue;
      const watcher = this._watchers.get(watchKey);
      if (watcher) { try { watcher.close(); } catch {} }
      this._watchers.delete(watchKey);
      this._watchedDirs.delete(watchKey);
    }
    if (previousCanonical) {
      for (const filePath of this._knownFiles.keys()) {
        if (functions1.isInside(previousCanonical, filePath)) this._knownFiles.delete(filePath);
      }
    }
  }

  _refreshRoot(root) {
    const previousCanonical = root.canonical;
    const previousDev = root.dev;
    const previousIno = root.ino;
    const resolved = functions1.resolveRoot(root);
    root.configuredPath = resolved.configuredPath;
    root.canonicalPath = resolved.canonicalPath;
    root.validationStatus = resolved.validationStatus;
    root.refusalCode = resolved.refusalCode;
    root.dev = resolved.dev;
    root.ino = resolved.ino;
    root.canonical = resolved.validationStatus === 'validated' ? resolved.canonicalPath : null;
    if (previousCanonical && (
      previousCanonical !== root.canonical
      || previousDev !== root.dev
      || previousIno !== root.ino
    )) this._detachRoot(root, previousCanonical);
    this._rootWatch.ensure(root); // (Re)attach the root-dir watcher for this canonical root
    return !!root.canonical;
  }

  start() {
    if (this._stopped) return;
    for (const root of this._roots) {
      if (!this._refreshRoot(root)) {
        // If the dir simply doesn't exist, silently skip — the user may not
        // have that provider installed / run yet (the periodic scan attaches
        // it if it later appears). If it exists but failed canonicalization
        // (symlinked), surface that as an error so misconfigurations are loud.
        this._refuseRootOnce(root);
      }
    }
    // Timers arm even when nothing canonicalized yet: a root created after
    // start() (fresh install; dev sandboxes) attaches on a later scan tick.
    //
    // The ONE-TIME boot-time pass now runs through the
    // SAME async tick as the 60s recurring scan (`_scanAndWatchAsync`) — the
    // synchronous twin this comment used to describe (`_scanAndWatchSync`) is retired.
    // start() itself stays a synchronous, non-async-returning call (server.js calls
    // jsonlWatcher.start() fire-and-forget, matching this contract), so the initial
    // pass is kicked off here without blocking start()'s return; `_initialScanDone`
    // flips true only once that first async tick genuinely resolves (see the
    // `_initialScanDone` field comment above — the indexing-pass-is-silent contract is
    // unchanged, just now gated on the async tick's completion instead of the sync
    // call returning). `_initialScanPromise` is exposed so callers/tests that need to
    // observe the post-scan state (watchedDirsSnapshot()/rootHealthSnapshot()) can
    // await it instead of relying on start() itself finishing the walk synchronously.
    this._initialScanPromise = new Promise((resolve) => { this._resolveInitialScan = resolve; });
    this._scanAndWatchAsync().catch((e) => { this.emit('error', e); this._finishInitialScan(); });
    this._scanTimer = S.MAINLOOP_JOB_SPANS_ENABLED
      ? S.namedInterval('fs-watcher:scan', () => this._scanAndWatch(), 60000)
      : setInterval(() => this._scanAndWatch(), 60000);
    this._rescanTimer = setInterval(() => { this._rescanWatchedDirs().catch(() => {}); }, RESCAN_MS);
  }

  /**
   * Stop scanning and event delivery.
   * @param {{ closeHandles?: boolean }} [options]
   *   closeHandles (default true): close every directory watch handle. Those closes go to
   *   the watch worker, so the libuv FSEvents semaphore wait no longer blocks this loop.
   *   false: leave the OS handles open for the process to reclaim at exit. ONLY for callers about to
   *   exit (each close rebuilds the shared FSEventStream, which can be slow). The maps are
   *   still cleared so getKnownFiles()/introspection stay consistent.
   */
  stop({ closeHandles = true } = {}) {
    this._stopped = true;
    this._finishInitialScan(); // a stop mid-walk must not leave _initialScanPromise awaiters hanging
    if (this._scanTimer) { clearInterval(this._scanTimer); this._scanTimer = null; }
    if (this._rescanTimer) { clearInterval(this._rescanTimer); this._rescanTimer = null; }
    for (const [, timer] of this._debounceTimers) clearTimeout(timer);
    this._debounceTimers.clear();
    if (closeHandles) {
      for (const [entry, watcher] of this._watchers) {
        try { watcher.close(); } catch (e) { console.error(`[jsonl-watcher] close error for ${entry}:`, e.message); }
      }
    }
    this._rootWatch.closeAll({ closeHandles }); // Root watchers: same closeHandles contract
    this._watchers.clear();
    this._watchedDirs.clear();
  }

  /** Get a snapshot of all known JSONL files */
  getKnownFiles() {
    return new Map(this._knownFiles);
  }

  /** Diagnostic/test helper: the directories currently under fs.watch. */
  watchedDirsSnapshot() {
    return [...this._watchedDirs.values()].map((r) => r.dir);
  }

  /**
   * Diagnostic/test helper: the watch-limit episode (null when no episode is open). See
   * lib/fs-watcher-watch-budget.js — { code, startedAt, failures, suspendedUntil, probing }.
   */
  watchLimitSnapshot() {
    return this._watchLimit.snapshot();
  }

  rootHealthSnapshot() {
    return this._roots.map((root) => {
      const attachedDirs = [...this._watchedDirs.values()]
        .filter((record) => record.root === root)
        .map((record) => record.dir);
      return {
        name: root.name,
        configuredPath: root.configuredPath || root.dir || '',
        canonicalPath: root.canonical || root.canonicalPath || '',
        dev: Number(root.dev) || 0,
        ino: Number(root.ino) || 0,
        validationStatus: root.canonical
          ? (attachedDirs.length > 0 ? 'attached' : 'validated')
          : root.validationStatus,
        refusalCode: root.refusalCode || '',
        attachedDirs,
        lastEventAt: Number(root.lastEventAt) || 0,
        lastReconciliationAt: Number(root.lastReconciliationAt) || 0,
        cursorLag: root.cursorLag == null ? null : Number(root.cursorLag),
      };
    });
  }

  updateRootHealth(name, patch = {}) {
    const root = this._roots.find((candidate) => candidate.name === name);
    if (!root) return false;
    if (patch.lastReconciliationAt != null) root.lastReconciliationAt = Number(patch.lastReconciliationAt) || 0;
    if (patch.cursorLag != null) root.cursorLag = Number(patch.cursorLag) || 0;
    return true;
  }

  // The 60s timer and start()'s initial pass both call
  // this; it now has a single body (the synchronous twin and its dispatch flag are
  // retired — see the module-header comment). The 60s namedInterval invokes this
  // fire-and-forget; without this catch a rejection in the async pump would surface
  // as an unhandledRejection (the jittered continuation path already routes
  // rejections to 'error').
  _scanAndWatch() {
    return this._scanAndWatchAsync().catch((e) => this.emit('error', e));
  }

  // Ends the silent indexing pass: on the first walk that runs to completion (all continuation
  // slices), on a slice error, or on stop(). Idempotent; resolves _initialScanPromise once.
  _finishInitialScan() {
    this._initialScanDone = true;
    const resolve = this._resolveInitialScan;
    this._resolveInitialScan = null;
    if (resolve) resolve();
  }

  // ── Async scan tick ──────────────────────────
  //
  // Every fs call below is fs.promises, and the whole tick is a wall-clock-budgeted
  // async generator so a slow/CloudStorage-backed readdir/lstat/realpath never blocks
  // the event loop: this is now the ONLY scan implementation — the
  // synchronous twin (_scanAndWatchSync/_scanProjectsRoot/_scanDatedRoot/
  // _datedLeafDirs) that used to sit above this banner is retired.
  //
  // Structure: `_scanAndWatchAsync` pumps an async generator (`_scanTickSteps`,
  // built from `_scanProjectsRootStepsAsync` / `_scanDatedRootStepsAsync` /
  // `_ensureWatchedDirAsyncSteps` / `_attachWalkStepsAsync` via `yield*`
  // delegation) and checks `Date.now() < deadline` after every yield. A yield point
  // is a "directory" boundary (one project dir, one dated leaf dir) except inside
  // the attach walk over a single directory's files, which yields every 64 entries
  // per the "huge dir" carve-out. If the deadline is hit mid-generator,
  // the generator object itself (with all its local loop state) is stashed on
  // `this._scanContinuationGen` and resumed by a jittered setTimeout — no separate
  // "continuation queue" data structure is needed because a paused JS generator
  // already *is* the continuation.
  //
  // Attribution: the top-level call from the 60s namedInterval('fs-watcher:scan', …)
  // tags the whole tick via perf-tracker's AsyncLocalStorage-backed `wrap()` — that
  // tag follows every `await` inside this call graph (getOp()/getActiveOpName() read
  // the live ALS store), so every executed slice of work between awaits is named,
  // not just the synchronous prefix before the first await. Continuation resumes
  // (the jittered setTimeout below) re-wrap with the same span name for the same
  // reason — a setTimeout callback starts a fresh ALS context, so without an
  // explicit re-wrap a continuation's slices would fall back to `(unknown)`.

  async _scanAndWatchAsync() {
    if (this._stopped) return;
    // Overlapping runs are silently skipped, never queued — the
    // periodic tick and a jittered continuation resume can otherwise race.
    if (this._scanTickInFlight) return;
    this._scanTickInFlight = true;
    try {
      const deadline = Date.now() + this._scanBudgetMs;
      let gen = this._scanContinuationGen;
      if (!gen) {
        gen = this._scanTickSteps();
        this._scanContinuationCycles = 0;
      }
      let step;
      do {
        step = await gen.next();
      } while (!step.done && Date.now() < deadline);
      if (step.done) {
        this._scanContinuationGen = null;
        this._scanContinuationCycles = 0;
        this._finishInitialScan();
        return;
      }
      // Budget exceeded with work remaining: keep the generator (it holds the
      // continuation point) and reschedule with jitter so many watcher instances
      // in one process don't all wake on the same tick.
      this._scanContinuationGen = gen;
      this._scanContinuationCycles += 1;
      const [jitterMin, jitterMax] = this._scanContinuationJitterMs;
      const jitterSpan = Math.max(0, jitterMax - jitterMin);
      const jitter = jitterMin + (jitterSpan > 0 ? Math.floor(Math.random() * jitterSpan) : 0);
      setTimeout(() => {
        if (this._stopped) return;
        const resume = () => this._scanAndWatchAsync();
        const wrapped = S.MAINLOOP_JOB_SPANS_ENABLED ? S.wrap('fs-watcher:scan', resume) : resume;
        wrapped().catch((e) => { this.emit('error', e); this._finishInitialScan(); });
      }, jitter);
    } finally {
      this._scanTickInFlight = false;
    }
  }

  async *_scanTickSteps() {
    for (const root of this._roots) {
      if (this._stopped) return;
      // Late canonicalization mirrors the sync path: a root whose directory
      // didn't exist at start() attaches on the first tick that sees it.
      if (root.ensureDir && !root.canonical) await fs.promises.mkdir(root.dir, { recursive: true }).catch((e) => this.emit('error', e));
      const attached = await this._refreshRootAsync(root);
      if (!attached) {
        await this._refuseRootOnceAsync(root);
        yield;
        continue;
      }
      try {
        if (root.layout === 'projects') yield* this._scanProjectsRootStepsAsync(root);
        else if (root.layout === 'dated') yield* this._scanDatedRootStepsAsync(root);
        else yield* this._ensureWatchedDirAsyncSteps(root, root.canonical, `${root.name}:.`, root.projectEntry || root.name);
        root.lastReconciliationAt = Date.now();
      } catch (e) {
        this.emit('error', e);
      }
      yield;
    }
  }

  async _refreshRootAsync(root) {
    const previousCanonical = root.canonical;
    const previousDev = root.dev;
    const previousIno = root.ino;
    const resolved = await functions1.resolveRootAsync(root);
    root.configuredPath = resolved.configuredPath;
    root.canonicalPath = resolved.canonicalPath;
    root.validationStatus = resolved.validationStatus;
    root.refusalCode = resolved.refusalCode;
    root.dev = resolved.dev;
    root.ino = resolved.ino;
    root.canonical = resolved.validationStatus === 'validated' ? resolved.canonicalPath : null;
    if (previousCanonical && (
      previousCanonical !== root.canonical
      || previousDev !== root.dev
      || previousIno !== root.ino
    )) this._detachRoot(root, previousCanonical);
    this._rootWatch.ensure(root); // Covers roots that appear/retarget after start()
    return !!root.canonical;
  }

  async _refuseRootOnceAsync(root) {
    if (!root?.dir) return;
    let exists = true;
    try { await fs.promises.access(root.dir); } catch { exists = false; }
    if (!exists) return;
    const canonicalTarget = root.canonicalPath || '';
    const code = root.refusalCode || 'uncanonicalized';
    const detail = code === 'root-symlink' && canonicalTarget
      ? `path is a symlink to canonical target ${canonicalTarget}`
      : `validation failed (${code})${canonicalTarget ? ` for canonical target ${canonicalTarget}` : ''}`;
    const message = `[jsonl-watcher] refusing to watch ${root.dir}: ${detail}`;
    const kind = `root-${code}`;
    if (this._warnRefusalOnce(kind, root.dir, message)) this.emit('error', new Error(message));
  }

  async *_scanProjectsRootStepsAsync(root) {
    // A probe attach from the previous pass that produced no watch-limit failure means the OS
    // limit came back — the episode is over before this pass starts.
    this._endWatchLimitEpisodeIfProbed();
    // Re-attach the root's own watch if an episode dropped its (dead) handle. ensure() is
    // idempotent and skips while the episode is still suspended, so this is the scan-cadence retry
    // for the root path — no per-root reattach timer.
    this._rootWatch.ensure(root);
    let entries;
    try {
      entries = await fs.promises.readdir(root.canonical);
    } catch {
      return;
    }
    // Pass 1: collect every project dir with its mtime so the watch set can be ranked
    // most-recently-modified-first and capped (the readdir/lstat/realpath/containment checks are
    // the same ones this loop always did). This array is generator state, so a budget abort
    // resumes the same pass instead of restarting it.
    const candidates = [];
    for (const entry of entries) {
      const watchKey = root.name === 'claude' ? entry : `${root.name}:${entry}`;
      const projectDir = path.join(root.canonical, entry);
      let lstat;
      try { lstat = await fs.promises.lstat(projectDir); } catch { yield; continue; }
      if (lstat.isSymbolicLink()) {
        this._warnRefusalOnce('project-symlink', path.join(root.canonical, entry), `[jsonl-watcher] skipping symlinked project dir: ${entry}`);
        yield; continue;
      }
      if (!lstat.isDirectory()) { yield; continue; }
      // Belt-and-suspenders: even if lstat didn't see a symlink, verify the
      // fully-resolved path stays inside the canonical root.
      let canonical;
      try { canonical = await fs.promises.realpath(projectDir); } catch { yield; continue; }
      if (!functions1.isInside(root.canonical, canonical)) {
        this._warnRefusalOnce('project-escape', canonical, `[jsonl-watcher] skipping project dir that escapes root: ${entry}`);
        yield; continue;
      }
      candidates.push({ key: watchKey, projectDir, projectEntry: entry, mtimeMs: Number(lstat.mtimeMs) || 0 });
      yield; // budget checkpoint: one project directory collected
    }
    // Pass 2: attach only the active, top-cap dirs. Every other dir is still walked (indexed)
    // here, so it stays covered by the root-dir watch + this 60 s scan and is promoted when it
    // becomes active again. `root.watchPlan` feeds the episode message's fallback count.
    //
    // Steady-state cost control (a real box has ~2.6k dirs outside the cap, and this pass runs
    // every 60 s): an unwatched dir is walked only when
    //   1. its directory mtime changed since the last walk — create/delete/rename moves the dir
    //      mtime, so a new session file is indexed on the very next scan, or
    //   2. it is inside this scan's bounded round-robin quota. Appends to an EXISTING file do not
    //      move the dir mtime, so they ride the round-robin instead: with `Q` dirs walked per scan
    //      a full cycle takes ceil(unwatched / Q) scans, i.e. every unwatched dir is re-walked
    //      within `S.UNWATCHED_CYCLE_SCANS` scans (≈20 min at the 60 s cadence) — the documented
    //      worst-case latency for an append in an idle (out-of-window) dir. Walking all ~2.6k
    //      dirs every scan (what this loop did before the quota) is the CPU regression this bounds.
    const desired = S.selectWatchSet(candidates, {
      now: Date.now(), activeWindowMs: this._activeWindowMs, maxWatches: this._maxWatches,
    });
    root.watchPlan = { candidates: candidates.length, watching: desired.size };
    const unwatchedUnchanged = []; // mtime unchanged since the last walk → round-robin candidates
    for (const candidate of candidates) {
      if (this._stopped) return;
      const alreadyAttached = this._watchers.has(candidate.key) || this._attaching.has(candidate.key);
      if (alreadyAttached) { yield; continue; }
      if (desired.has(candidate.key) && !this._watchLimit.isSuspended()) {
        this._watchLimit.noteProbe(); // this attempt, if it survives the pass, ends the episode
        this._noteDirWalked(candidate.key, candidate.mtimeMs);
        yield* this._ensureWatchedDirAsyncSteps(root, candidate.projectDir, candidate.key, candidate.projectEntry);
      } else if (this._walkedDirMtime.get(candidate.key) !== candidate.mtimeMs) {
        // Not watched (outside the window/cap, or an episode is suspended) and changed: index/diff.
        this._noteDirWalked(candidate.key, candidate.mtimeMs);
        yield* this._attachWalkStepsAsync(candidate.projectDir, root, candidate.projectEntry);
      } else {
        unwatchedUnchanged.push(candidate);
      }
      yield; // budget checkpoint: one project directory attached (or indexed)
    }
    yield* this._walkUnwatchedRoundRobinAsync(root, unwatchedUnchanged);
    // Forget dirs that no longer exist under this root (the map must not grow without bound across
    // a long-lived process).
    const present = new Set(candidates.map((c) => c.key));
    for (const key of this._walkedKeysByRoot.get(root) || []) {
      if (!present.has(key)) this._walkedDirMtime.delete(key);
    }
    this._walkedKeysByRoot.set(root, present);
    this._evictUnplannedProjectWatches(root, desired);
    yield;
  }

  /** Record the directory mtime observed by the walk we are about to do (see the pass-2 comment). */
  _noteDirWalked(watchKey, mtimeMs) {
    this._walkedDirMtime.set(watchKey, mtimeMs);
  }

  /**
   * Walk a bounded slice of the unwatched dirs whose mtime did not change, so an append to an
   * existing (unwatched) session file is still seen within `S.UNWATCHED_CYCLE_SCANS` scans. The
   * quota scales with the unwatched count so the CYCLE is bounded in scans rather than in dirs, and
   * it is capped so a single scan never walks an unbounded number. `_unwatchedCursor` is a plain
   * modulo cursor over the (rebuilt-per-scan, readdir-ordered) list, mirroring `_rescanCursor`.
   */
  async *_walkUnwatchedRoundRobinAsync(root, unwatchedUnchanged) {
    if (unwatchedUnchanged.length === 0) return;
    const quota = Math.min(
      S.UNWATCHED_WALKS_MAX,
      Math.max(this._rescanDirsPerTick, Math.ceil(unwatchedUnchanged.length / S.UNWATCHED_CYCLE_SCANS)),
    );
    const limit = Math.min(quota, unwatchedUnchanged.length);
    for (let n = 0; n < limit; n += 1) {
      if (this._stopped) return;
      const idx = this._unwatchedCursor % unwatchedUnchanged.length;
      this._unwatchedCursor = (idx + 1) % unwatchedUnchanged.length;
      const candidate = unwatchedUnchanged[idx];
      yield* this._attachWalkStepsAsync(candidate.projectDir, root, candidate.projectEntry);
      yield; // budget checkpoint: one round-robin dir re-walked
    }
  }

  // Dated layout, async twin of _scanDatedRoot: watch only the newest maxLeafDirs
  // day dirs; yields once per leaf dir considered (budget checkpoint).
  async *_scanDatedRootStepsAsync(root) {
    const leafDirs = await this._datedLeafDirsAsync(root);
    for (const leaf of leafDirs) {
      const rel = path.relative(root.canonical, leaf);
      const watchKey = `${root.name}:${rel}`;
      if (!this._watchers.has(watchKey)) {
        yield* this._ensureWatchedDirAsyncSteps(root, leaf, watchKey, root.projectEntry || root.name);
      }
      yield;
    }
    // Drop watchers for day dirs that rotated out of the newest-K window.
    const keep = new Set(leafDirs.map((d) => `${root.name}:${path.relative(root.canonical, d)}`));
    for (const [watchKey, rec] of this._watchedDirs) {
      if (rec.root !== root) continue;
      if (keep.has(watchKey)) continue;
      const w = this._watchers.get(watchKey);
      if (w) { try { w.close(); } catch { /* expected: watcher may already be closed by its own 'error' handler */ } }
      this._watchers.delete(watchKey);
      this._watchedDirs.delete(watchKey);
    }
    yield;
  }

  // Mtime-skip cache: a directory listing keyed by its own canonical path is
  // reused (no readdir) when the directory's mtime hasn't changed since the cached
  // read AND the cached read is old enough to trust (DATED_DIR_CACHE_MIN_AGE_MS —
  // see the constant's comment for why: coarse mtime granularity right after a
  // write is indistinguishable from "unchanged"). Applies at every level of the
  // dated tree (root/year/month), so a quiet ~/.codex/sessions tree skips real
  // syscalls at every level on most 60s ticks, not just the leaf level.
  async _cachedListSortedDescAsync(dir, re) {
    let stat;
    try { stat = await fs.promises.lstat(dir); } catch {
      this._datedDirCache.delete(dir);
      return [];
    }
    const cached = this._datedDirCache.get(dir);
    if (cached && cached.mtimeMs === stat.mtimeMs && (Date.now() - cached.cachedAtMs) >= DATED_DIR_CACHE_MIN_AGE_MS) {
      return cached.names;
    }
    let names = [];
    try { names = await fs.promises.readdir(dir); } catch { return []; }
    const filtered = names.filter((n) => re.test(n)).sort().reverse();
    this._datedDirCache.set(dir, { mtimeMs: stat.mtimeMs, names: filtered, cachedAtMs: Date.now() });
    return filtered;
  }

  async _safeSubdirAsync(root, parent, name) {
    const p = path.join(parent, name);
    let lstat;
    try { lstat = await fs.promises.lstat(p); } catch { return null; }
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return null;
    let canonical;
    try { canonical = await fs.promises.realpath(p); } catch { return null; }
    if (!functions1.isInside(root.canonical, canonical)) return null;
    return p;
  }

  async _datedLeafDirsAsync(root) {
    const out = [];
    outer:
    for (const year of await this._cachedListSortedDescAsync(root.canonical, /^\d{4}$/)) {
      const yearDir = await this._safeSubdirAsync(root, root.canonical, year);
      if (!yearDir) continue;
      for (const month of await this._cachedListSortedDescAsync(yearDir, /^\d{2}$/)) {
        const monthDir = await this._safeSubdirAsync(root, yearDir, month);
        if (!monthDir) continue;
        for (const day of await this._cachedListSortedDescAsync(monthDir, /^\d{2}$/)) {
          const dayDir = await this._safeSubdirAsync(root, monthDir, day);
          if (!dayDir) continue;
          out.push(dayDir);
          if (out.length >= root.maxLeafDirs) break outer;
        }
      }
    }
    return out;
  }

  // Async twin of _ensureWatchedDir. An async *generator* (not a plain async
  // function) so the periodic-scan callers above can `yield*` into it and let the
  // outer budget pump checkpoint mid-attach-walk on a huge directory. Callers that
  // are NOT on the budgeted periodic path (the fs.watch reattach-on-error handler
  // below) drain it to completion via `_ensureWatchedDirAsync`.
  async *_ensureWatchedDirAsyncSteps(root, dir, watchKey, projectEntry) {
    if (this._stopped || this._watchers.has(watchKey) || this._attaching.has(watchKey)) return;
    this._attaching.add(watchKey); // reserve synchronously: the walk below awaits before fs.watch
    try {
      const rec = { dir, root, projectEntry };

      // Reconcile against prior _knownFiles entries for this dir (fresh attach: none;
      // reattach: catches files that appeared/grew/vanished while unwatched).
      yield* this._attachWalkStepsAsync(dir, root, projectEntry);

      // While an ENOSPC/EMFILE episode is suspended, open no new per-dir handle — the walk
      // above still indexed this dir; the next scan retries one probe after the backoff.
      if (this._watchLimit.isSuspended()) return;

      // Set up the watcher (non-recursive). Symlink checks happen in _handleFileEvent.
      this._watchedDirs.set(watchKey, rec);
      const watcher = this._watch(dir, {}, (eventType, filename) => {
        if (!filename || this._stopped) return;
        if (!filename.endsWith('.jsonl') && !filename.endsWith('.jsonl.bak')) return;
        const filePath = path.join(dir, filename);
        this._debouncedHandle(filePath, dir, watchKey);
      });

      watcher.on('error', (err) => {
        this._watchers.delete(watchKey);
        // An OS watch-limit failure is a per-EPISODE condition, not a per-dir one. Report it
        // once (see _noteWatchLimit), schedule NO per-dir reattach (the scan retries after the
        // episode's backoff) and keep NO _watchedDirs record — we are not watching this dir, and
        // the next scan re-plans it from its mtime (its files were already indexed by the walk
        // above). Checked before syncAttach because libuv delivers EMFILE on the async path too
        // (src/unix/fsevents.c broadcasts UV_EMFILE to every watcher at once).
        if (S.isWatchLimitError(err)) {
          // Drop the (dead) handle rather than keeping it: `_watchers`/`_watchedDirs` must not claim
          // a dir we are not watching, and close() is idempotent on an already-dead client handle
          // (lib/watch-worker-client.js marks it closed on a sync attach failure).
          try { watcher.close(); } catch { /* expected: the handle already errored; close() is idempotent */ }
          this._watchedDirs.delete(watchKey);
          this._noteWatchLimit(err, root);
          return;
        }
        this._watchedDirs.set(watchKey, rec);
        // The sync attach throw (missing dir) is now this async 'error' — same shape
        // as the catch it replaced: keep the dir recorded and report, with NO reattach timer.
        if (err && err.syncAttach) { this.emit('error', err); return; }
        // Reattach on error with delay — same delay/shape as the sync path, but
        // resumes via the async attach so it never touches sync fs.
        try { watcher.close(); } catch { /* expected: the watcher already errored, close() may throw again harmlessly */ }
        if (!this._stopped) {
          setTimeout(() => {
            this._ensureWatchedDirAsync(root, dir, watchKey, projectEntry).catch((e) => this.emit('error', e));
          }, REATTACH_DELAY_MS);
        }
      });

      this._watchers.set(watchKey, watcher);
    } finally {
      this._attaching.delete(watchKey);
    }
  }

  // Drains _ensureWatchedDirAsyncSteps to completion, ignoring the tick budget.
  // Used only off the periodic-scan path (the fs.watch reattach-on-error handler),
  // where there is no outer pump to checkpoint against.
  async _ensureWatchedDirAsync(root, dir, watchKey, projectEntry) {
    // eslint-disable-next-line no-unused-vars
    for await (const _step of this._ensureWatchedDirAsyncSteps(root, dir, watchKey, projectEntry)) { /* no-op: draining without a budget check */ }
  }

  // Attach/reattach walk, async + chunked. Yields every 64 entries so a
  // huge directory still gets budget-checkpointed even though it's a single
  // "directory" from the caller's point of view (the carve-out:
  // checkpoint between directories, or every 64 entries inside one huge directory).
  async *_attachWalkStepsAsync(dir, root, projectEntry) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir);
    } catch (e) {
      console.error(`[jsonl-watcher] initial scan error for ${dir}:`, e.message);
      return;
    }
    const seen = new Set();
    let count = 0;
    for (const file of entries) {
      if (file.endsWith('.jsonl') || file.endsWith('.jsonl.bak')) {
        const filePath = path.join(dir, file);
        try {
          const lstat = await fs.promises.lstat(filePath);
          if (!lstat.isSymbolicLink() && lstat.isFile()) {
            seen.add(filePath);
            const prev = this._knownFiles.get(filePath);
            this._knownFiles.set(filePath, { size: lstat.size, mtimeMs: lstat.mtimeMs });
            const sessionId = this._sessionIdFor(root, filePath);
            if (sessionId) {
              // Only emit on reattach (when we already had prior state for this
              // dir). The very first scan must stay silent — emitting file-new
              // for every existing file at startup would re-import the whole
              // history on every restart.
              if (prev === undefined && this._initialScanDone) {
                this.emit('file-new', {
                  provider: root.name,
                  filePath, projectDir: dir, projectEntry, sessionId,
                  size: lstat.size, mtimeMs: lstat.mtimeMs, birthtimeMs: lstat.birthtimeMs,
                });
              } else if (prev && (prev.size !== lstat.size || prev.mtimeMs !== lstat.mtimeMs)) {
                this.emit('file-change', {
                  provider: root.name,
                  filePath, projectDir: dir, projectEntry, sessionId,
                  size: lstat.size, mtimeMs: lstat.mtimeMs,
                });
              }
            }
          }
        } catch { /* expected: file may be deleted between readdir and stat */ }
      }
      count += 1;
      if (count % 64 === 0) yield; // huge-dir budget checkpoint
    }
    // Detect files that disappeared while we were not watching.
    for (const filePath of this._knownFiles.keys()) {
      if (!filePath.startsWith(dir + path.sep)) continue;
      if (seen.has(filePath)) continue;
      const filename = path.basename(filePath);
      const sessionId = this._sessionIdFor(root, filePath);
      this._knownFiles.delete(filePath);
      if (!sessionId) continue;
      const wasBak = filename.endsWith('.bak');
      const becameBak = !wasBak && this._knownFiles.has(filePath + '.bak');
      this.emit('file-rename', {
        provider: root.name,
        filePath, projectDir: dir, projectEntry, sessionId,
        isBak: wasBak || becameBak,
      });
    }
  }

  _sessionIdFor(root, filePath) {
    if (root && root.sessionIdFromPath) {
      try { return root.sessionIdFromPath(filePath) || ''; } catch { return ''; }
    }
    return functions1.defaultSessionIdFromPath(filePath);
  }

  _ensureWatchedDir(root, dir, watchKey, projectEntry) {
    if (this._stopped || this._watchers.has(watchKey) || this._attaching.has(watchKey)) return; // An async attach owns it
    const rec = { dir, root, projectEntry };

    // Reconcile against any prior _knownFiles entries for this dir. On a
    // fresh attach there are none and this is a plain index. On a reattach
    // (after fs.watch error + 5s gap) the diff catches files that appeared,
    // grew, or vanished while we were not listening — without it those
    // events are silently lost.
    const seen = new Set();
    // This walk
    // (readdirSync + per-file lstatSync, unbounded) is one of the two unwrapped sites
    // made attributable here — wrapped as its own closure so it can be run either
    // directly (flag off, byte-identical old behavior) or inside a named perf span.
    const attachWalk = () => {
      try {
        for (const file of fs.readdirSync(dir)) {
          if (!file.endsWith('.jsonl') && !file.endsWith('.jsonl.bak')) continue;
          const filePath = path.join(dir, file);
          try {
            const lstat = fs.lstatSync(filePath);
            if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
            seen.add(filePath);
            const prev = this._knownFiles.get(filePath);
            this._knownFiles.set(filePath, { size: lstat.size, mtimeMs: lstat.mtimeMs });
            const sessionId = this._sessionIdFor(root, filePath);
            if (!sessionId) continue;
            // Only emit on reattach (when we already had prior state for this
            // dir). The very first scan must stay silent — emitting file-new
            // for every existing file at startup would re-import the whole
            // history on every restart.
            if (prev === undefined && this._initialScanDone) {
              this.emit('file-new', {
                provider: root.name,
                filePath, projectDir: dir, projectEntry, sessionId,
                size: lstat.size, mtimeMs: lstat.mtimeMs, birthtimeMs: lstat.birthtimeMs,
              });
            } else if (prev && (prev.size !== lstat.size || prev.mtimeMs !== lstat.mtimeMs)) {
              this.emit('file-change', {
                provider: root.name,
                filePath, projectDir: dir, projectEntry, sessionId,
                size: lstat.size, mtimeMs: lstat.mtimeMs,
              });
            }
          } catch {} // file may be deleted between readdir and stat
        }
        // Detect files that disappeared while we were not watching.
        for (const filePath of this._knownFiles.keys()) {
          if (!filePath.startsWith(dir + path.sep)) continue;
          if (seen.has(filePath)) continue;
          const filename = path.basename(filePath);
          const sessionId = this._sessionIdFor(root, filePath);
          this._knownFiles.delete(filePath);
          if (!sessionId) continue;
          // isBak: was it renamed to.bak? Check the sibling we track.
          const wasBak = filename.endsWith('.bak');
          const becameBak = !wasBak && this._knownFiles.has(filePath + '.bak');
          this.emit('file-rename', {
            provider: root.name,
            filePath, projectDir: dir, projectEntry, sessionId,
            isBak: wasBak || becameBak,
          });
        }
      } catch (e) { console.error(`[jsonl-watcher] initial scan error for ${dir}:`, e.message); }
    };
    if (S.MAINLOOP_JOB_SPANS_ENABLED) S.runSync('fs-watcher:attach-walk', attachWalk);
    else attachWalk();

    // Set up the watcher (non-recursive — one watcher per directory). The
    // actual symlink check happens in _handleFileEvent so that a file that
    // is later replaced by a symlink is still filtered.
    this._watchedDirs.set(watchKey, rec);
    const watcher = this._watch(dir, {}, (eventType, filename) => {
      if (!filename || this._stopped) return;
      if (!filename.endsWith('.jsonl') && !filename.endsWith('.jsonl.bak')) return;
      const filePath = path.join(dir, filename);
      this._debouncedHandle(filePath, dir, watchKey);
    });

    watcher.on('error', (err) => {
      this._watchers.delete(watchKey);
      this._watchedDirs.set(watchKey, rec);
      // The sync attach throw arrives here now — the try/catch it replaced, no timer.
      if (err && err.syncAttach) { this.emit('error', err); return; }
      // Reattach on error with delay
      try { watcher.close(); } catch { /* expected: the watcher already errored, close() may throw again harmlessly */ }
      if (!this._stopped) {
        setTimeout(() => this._ensureWatchedDir(root, dir, watchKey, projectEntry), REATTACH_DELAY_MS);
      }
    });

    this._watchers.set(watchKey, watcher);
  }

  // Async so the readdir/lstat run on libuv's threadpool, NOT the main event loop. On a primary
  // with many cold Dropbox-backed project dirs, the old synchronous per-second rescan was a
  // blocking-syscall storm (the low-CPU `(unknown)` freezes the perf census traced here). The
  // in-flight guard keeps a slow cold tick from stacking with the next 1s timer fire.
  async _rescanWatchedDirs() {
    if (this._stopped || this._rescanInFlight) return;
    const watched = Array.from(this._watchedDirs);
    if (watched.length === 0) return;
    this._rescanInFlight = true;
    try {
      const limit = Math.min(this._rescanDirsPerTick, watched.length);
      for (let n = 0; n < limit; n++) {
        const idx = this._rescanCursor % watched.length;
        const [watchKey, rec] = watched[idx];
        this._rescanCursor = (idx + 1) % watched.length;
        await this._scanWatchedDir(watchKey, rec);
      }
    } finally {
      this._rescanInFlight = false;
    }
  }

  async _scanWatchedDir(watchKey, rec) {
    let files = [];
    try {
      files = await fs.promises.readdir(rec.dir);
    } catch {
      return;
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl') && !file.endsWith('.jsonl.bak')) continue;
      await this._handleFileEvent(path.join(rec.dir, file), rec.dir, watchKey);
    }
  }

  _debouncedHandle(filePath, dir, watchKey) {
    if (this._stopped) return;
    // Debounce: macOS FSEvents often fires duplicate events
    const existing = this._debounceTimers.get(filePath);
    if (existing) clearTimeout(existing);
    this._debounceTimers.set(filePath, setTimeout(() => {
      this._debounceTimers.delete(filePath);
      this._handleFileEvent(filePath, dir, watchKey).catch(() => {});
    }, DEBOUNCE_MS));
  }

  async _handleFileEvent(filePath, dir, watchKey) {
    if (this._stopped) return;
    const rec = this._watchedDirs.get(watchKey);
    const root = rec ? rec.root : this._roots[0];
    const projectEntry = rec ? rec.projectEntry : path.basename(dir);
    const filename = path.basename(filePath);
    const sessionId = this._sessionIdFor(root, filePath);
    if (!sessionId) return; // unextractable id (e.g. non-rollout jsonl in a codex day dir)

    let lstat;
    try {
      lstat = await fs.promises.lstat(filePath);
    } catch {
      // File was deleted or renamed away. Distinguish "renamed to.bak"
      // (compact rotation — we'll see a.jsonl.bak appear) from "actually
      // deleted" so downstream handlers can react appropriately.
      if (this._knownFiles.has(filePath)) {
        this._knownFiles.delete(filePath);
        const wasBak = filename.endsWith('.bak');
        const becameBak = !wasBak && fs.existsSync(filePath + '.bak');
        this.emit('file-rename', {
          provider: root.name,
          filePath, projectDir: dir, projectEntry, sessionId,
          isBak: wasBak || becameBak,
        });
      }
      return;
    }

    // Never follow a symlink — a JSONL-named symlink pointing outside the
    // watched tree must not be indexed.
    if (lstat.isSymbolicLink()) {
      this._warnRefusalOnce('file-symlink', filePath, `[jsonl-watcher] skipping symlinked file: ${filename}`);
      return;
    }
    if (!lstat.isFile()) return;

    const prev = this._knownFiles.get(filePath);
    this._knownFiles.set(filePath, { size: lstat.size, mtimeMs: lstat.mtimeMs });

    if (!prev) {
      root.lastEventAt = Date.now();
      this.emit('file-new', {
        provider: root.name,
        filePath, projectDir: dir, projectEntry, sessionId,
        size: lstat.size, mtimeMs: lstat.mtimeMs, birthtimeMs: lstat.birthtimeMs,
      });
    } else if (lstat.size !== prev.size || lstat.mtimeMs !== prev.mtimeMs) {
      root.lastEventAt = Date.now();
      this.emit('file-change', {
        provider: root.name,
        filePath, projectDir: dir, projectEntry, sessionId,
        size: lstat.size, mtimeMs: lstat.mtimeMs,
      });
    }
  }
};

S.__module.exports = { JsonlWatcher: S.JsonlWatcher, canonicalizeStrict: functions1.canonicalizeStrict, isInside: functions1.isInside, resolveRoot: functions1.resolveRoot };