'use strict';
/**
 * Root-dir watch.
 *
 * The watcher watched each *project* directory but never a provider ROOT, so a brand-new
 * project dir (a fresh worktree: ~/.claude/projects/<new-slug>/) stayed unreadable until the
 * 60 s scan. This module owns the ONE extra non-recursive fs.watch per canonical root that
 * closes that gap — a new dir is attached in ~one debounce window instead of a scan tick.
 *
 * Extracted out of lib/fs-watcher.js purely to keep that file inside its file-size ratchet
 * (tools/file-size-lint.js). Behaviour is identical to the in-file version, including the
 * per-layout rules, the symlink/containment refusals via the watcher's own
 * `_warnRefusalOnce` + the caller's `isInside`, the error→reattach after `reattachDelayMs`,
 * and the `closeHandles` contract. Moved the handle itself onto the caller's
 * watch client (`watcher._watch`, the watch worker thread) so open/close never blocks the main
 * loop; a sync attach failure now arrives as an `'error'` with `syncAttach` instead of a throw.
 * The scan is untouched and stays the backstop: a dir
 * created while this watch is closed/errored is still attached by `_scanAndWatchAsync`.
 *
 * createRootWatch(watcher, { isInside, reattachDelayMs }) →
 *   { ensure(root), close(root), closeAll({ closeHandles }), handleChild(root, filename), handles,
 *     events }
 *
 *   isInside        — the caller's canonical containment predicate (isInside in fs-watcher.js)
 *   reattachDelayMs — the caller's REATTACH_DELAY_MS (same delay the per-dir watchers use)
 *   watcher         — the JsonlWatcher this watch belongs to; this module reads `_stopped` and
 *                     `_watchLimit` (an open ENOSPC/EMFILE episode suspends new root
 *                     attaches) and calls `emit`, `_warnRefusalOnce`, `_refreshRootAsync`,
 *                     `_ensureWatchedDirAsync`, `_scanDatedRootStepsAsync` and (for an
 *                     ENOSPC/EMFILE failure) `_noteWatchLimit` on it.
 *   events          — read-only, monotonically increasing count of raw fs.watch callbacks
 *                     (every event, before any filtering). It is the liveness probe for the
 *                     tests: on macOS libuv keeps ONE FSEventStream per process and restarts it
 *                     whenever a watcher is added or removed, so a test that wants to measure
 *                     the root watch has to prove the stream is delivering — and proving it by
 *                     attaching a probe directory would itself add a watcher and restart the
 *                     stream. Reading this counter for a probe FILE under the root is watcher-free.
 */
const fs = require('fs');
const path = require('path');
const { isWatchLimitError } = require('./fs-watcher-watch-budget');

function createRootWatch(watcher, { isInside, reattachDelayMs }) {
  // root object → FSWatcher. Deliberately separate from the watcher's `_watchers`/
  // `_watchedDirs`, so `watchedDirsSnapshot()`/`rootHealthSnapshot()` keep meaning
  // "session dirs we read from".
  const handles = new Map();
  // Monotonic count of raw fs.watch callbacks, bumped BEFORE any filtering so it counts every
  // event the OS stream delivered for any canonical root. Exposed read-only as `events`.
  let events = 0;

  function close(root) {
    const handle = handles.get(root);
    if (!handle) return;
    handles.delete(root);
    try { handle.close(); } catch { /* expected: the watcher may already be closed (its own 'error' handler) */ }
  }

  function ensure(root) {
    if (watcher._stopped || !root.canonical || handles.has(root)) return;
    // While an ENOSPC/EMFILE episode is open, open no new root handle either — the root's
    // new-dir fast path is already covered by the 60 s scan, exactly like the per-dir case.
    if (watcher._watchLimit.isSuspended()) return;
    watcher._watchLimit.noteProbe(); // this attempt, if the pass produces no failure, ends the episode
    // The handle comes from the caller's watch client (the watch worker), so its
    // close() posts instead of blocking this loop on the libuv FSEvents semaphore.
    const handle = watcher._watch(root.canonical, {}, (eventType, filename) => {
      events += 1; // Count first — the callback firing is the liveness signal itself.
      if (!filename || watcher._stopped) return;
      handleChild(root, filename).catch((e) => watcher.emit('error', e));
    });
    handle.on('error', (err) => {
      // An OS watch-limit failure (ENOSPC/EMFILE) is per-EPISODE across the whole watcher, so
      // route it to the owner's once-per-episode reporter instead of one line per root. It arrives
      // through this branch because libuv also broadcasts UV_EMFILE on the async path. The dead
      // handle is dropped (close() is idempotent) with NO per-root reattach timer: `ensure()` gates
      // on the episode's suspension and retries after the backoff, on the scan's own cadence.
      if (isWatchLimitError(err)) { close(root); watcher._noteWatchLimit(err, root); return; }
      // A sync attach failure (root vanished) now arrives here, not as a throw —
      // report it with no reattach timer, exactly like the try/catch this replaced.
      if (err && err.syncAttach) { watcher.emit('error', err); return; }
      // Same shape as the per-dir watchers: drop the handle, then re-resolve the root (its
      // canonical target may have moved while we were down) and reattach.
      close(root);
      if (watcher._stopped) return;
      setTimeout(() => {
        if (watcher._stopped) return;
        watcher._refreshRootAsync(root).then(() => ensure(root)).catch((e) => watcher.emit('error', e));
      }, reattachDelayMs);
    });
    handles.set(root, handle);
  }

  // A direct child of a canonical root appeared. Per layout (mirrors what `_scanTickSteps`
  // derives for that layout — see `_scanProjectsRootStepsAsync`/`_scanDatedRootStepsAsync`):
  //   - 'projects': attach it through the SAME path the scan and the fs.watch reattach use,
  //     with the same watchKey/projectEntry (`entry`, prefixed by root name for non-claude
  //     roots) and the same symlink + isInside containment refusals.
  //   - 'dated': the immediate child of the root is a YEAR dir, never a leaf day dir, so
  //     there is nothing to attach here; re-run the (idempotent) dated step for the root so
  //     a brand-new year attaches its newest leaf dirs on this tick instead of 60 s later.
  //     NOTE: a new day dir under an EXISTING year is not visible to a root watcher; it still
  //     rides the 60 s scan.
  //   - 'flat': the root itself is the watched dir and its *.jsonl files are already covered
  //     by that per-dir watcher — a sub-directory is not a session location, so nothing to do
  //     (and the non-directory early return above means no duplicate file events).
  async function handleChild(root, filename) {
    if (filename.includes(path.sep)) return; // direct children only
    const child = path.join(root.canonical, filename);
    let lstat;
    try { lstat = await fs.promises.lstat(child); } catch { return; } // vanished again
    if (lstat.isSymbolicLink()) {
      watcher._warnRefusalOnce('project-symlink', child, `[jsonl-watcher] skipping symlinked project dir: ${filename}`);
      return;
    }
    if (!lstat.isDirectory()) return;
    let canonical;
    try { canonical = await fs.promises.realpath(child); } catch { return; }
    if (!isInside(root.canonical, canonical)) {
      watcher._warnRefusalOnce('project-escape', canonical, `[jsonl-watcher] skipping project dir that escapes root: ${filename}`);
      return;
    }
    if (root.layout === 'projects') {
      const watchKey = root.name === 'claude' ? filename : `${root.name}:${filename}`;
      await watcher._ensureWatchedDirAsync(root, child, watchKey, filename);
    } else if (root.layout === 'dated' && /^\d{4}$/.test(filename)) {
      // eslint-disable-next-line no-unused-vars
      for await (const _step of watcher._scanDatedRootStepsAsync(root)) { /* no-op: drain without a tick budget */ }
    }
  }

  // Rides the same closeHandles contract as the per-dir watchers: fast-exit callers leave the
  // OS handles for the process to reclaim. The map is always cleared.
  function closeAll({ closeHandles = true } = {}) {
    if (closeHandles) {
      for (const [root, handle] of handles) {
        try { handle.close(); } catch (e) { console.error(`[jsonl-watcher] close error for root ${root.name}:`, e.message); }
      }
    }
    handles.clear();
  }

  return {
    ensure,
    close,
    closeAll,
    handleChild,
    handles,
    get events() { return events; },
  };
}

module.exports = { createRootWatch };
