'use strict';

/**
 * Watch client (main-thread side).
 *
 * The main-thread half of `workers/watch-worker.js`. Every directory watcher CTM owns is created
 * inside ONE forked child process (never a Node `Worker` thread: Node joins every such
 * thread synchronously inside `process.exit`, and its environment teardown closes
 * every `fs.watch` handle one at a time), so the `uv__fsevents_close` semaphore wait libuv performs
 * on macOS (src/unix/fsevents.c — one shared FSEventStream per loop, rebuilt on every
 * add/remove) blocks that child's thread instead of the thread that echoes keystrokes, AND the
 * kernel reclaims the child's watchers at SIGKILL with no per-handle close at all.
 *
 * The surface deliberately mirrors the slice of `fs.FSWatcher` the three owners use:
 *   - `watch(dir, options, listener)` returns a handle
 *   - `handle.on('error', fn)`
 *   - `handle.close()` — and, unlike `fs.FSWatcher.close()`, it NEVER blocks: it posts
 *     `{op:'unwatch', id}` and returns. A close that has to rebuild the process's FSEventStream
 *     is paid for by the child.
 *
 * createWatchClient({ childPath, forkFn, unref }) → { watch, close, killForExit, stats, _child }
 *   watch(dir, { persistent?: boolean }, listener(eventType, filename)) → WatchHandle
 *     - never throws for a missing/unwatchable directory: the failure arrives asynchronously as
 *       'error' with `.code` (e.g. 'ENOENT') and `.syncAttach === true`, exactly like the
 *       synchronous `fs.watch` throw it replaces. Every caller already has an 'error' listener.
 *     - `options` is accepted for call-site parity with `fs.watch`; the child always opens with
 *       `persistent: false` (every CTM caller passes that today).
 *     - An event whose `filename` is null is turned into one `{op:'rescan'}` request to the
 *       child and is NOT forwarded; the child answers with one ordinary event per directory entry.
 *   WatchHandle (an EventEmitter):
 *     - `.close()` posts the unwatch, marks the handle closed, returns immediately; later events
 *       for that id are dropped; idempotent.
 *     - emits 'error' (Error with `.code` from the child, `.syncAttach` on a sync attach failure).
 *   close({ kill = true }) → marks every handle closed and SIGKILLs the child; never awaits.
 *   killForExit() → synchronous, idempotent, no IPC; safe before any child was ever started.
 *   stats() → { live, opened, closed, errors, childAlive, childPid, eventsForwarded, rescans }.
 *   _child → the current ChildProcess (test hook; null before the first watch() and after exit).
 *
 * If the child exits or errors, every live handle gets 'error' with code 'WATCH_WORKER_EXIT'
 * and is marked closed; the next `watch()` lazily forks a fresh child. The owners already
 * reattach on 'error', which is what keeps a dead child a retry rather than data loss.
 */
const path = require('node:path');
const EventEmitter = require('node:events');
const { forkExecArgv } = require('@memda/shared/worker-heap-options');

const DEFAULT_CHILD_PATH = path.join(__dirname, '..', 'workers', 'watch-worker.js');
// Legacy alias: the file was hosted in a Node `Worker` thread until the exit-wedge design moved it
// into a child process. Nothing should import the old name; it stays so an out-of-tree
// caller does not break on the rename.
const DEFAULT_WORKER_PATH = DEFAULT_CHILD_PATH;

class WatchHandle extends EventEmitter {
  constructor(id, dir, listener) {
    super();
    this.id = id;
    this.dir = dir;
    this.closed = false;
    // Not a public field: the client calls it, exactly as `fs.watch` calls the listener it was
    // given (a throw from it is the caller's own uncaught exception, same as fs.watch's).
    this._listener = listener;
    this._client = null;
  }

  close() {
    if (this.closed) return; // idempotent — an 'error' listener may close an already-dead handle
    this.closed = true;
    if (this._client) this._client._unwatch(this);
  }
}

function createWatchClient({
  childPath = DEFAULT_CHILD_PATH,
  forkFn = require('node:child_process').fork,
  unref = true,
} = {}) {
  const handles = new Map(); // id -> WatchHandle (live only)
  const counters = { opened: 0, closed: 0, errors: 0, eventsForwarded: 0, rescans: 0 };
  let nextId = 0;
  let child = null;

  function post(message) {
    const current = child;
    if (!current || !current.connected) return;
    try {
      current.send(message, (error) => {
        if (!error) return;
        if (error.code === 'EPIPE' || error.code === 'ERR_IPC_CHANNEL_CLOSED') {
          /* expected: the child exited (or its channel closed) between the `connected` check and
             the send; its exit handler reports every handle it owned, so a lost post is reported
             rather than silently dropped */
          return;
        }
        /* expected: any other send failure is still just "the child is gone" — there is no caller
           to report it to, and the child's own exit/error handler owns the handle bookkeeping */
      });
    } catch {
      /* expected: a synchronous throw here is the same race (the channel closed mid-send); the
         child's exit handler reports every handle it owned */
    }
  }

  // Every live handle learns the child is gone, once. Owners reattach on 'error' (fs-watcher's
  // per-dir watchers and the review registry's discover pass), so the next watch() simply forks
  // a fresh child.
  function failAllLiveHandles(code, cause) {
    const live = [...handles.values()];
    handles.clear();
    for (const handle of live) {
      handle.closed = true;
      counters.errors += 1;
      const error = new Error(`watch worker ${code}${cause && cause.message ? `: ${cause.message}` : ''}`);
      error.code = code;
      handle.emit('error', error);
    }
  }

  // Both handlers are bound to the child that raised them: after close() (or a kill race)
  // a NEWER child may already own the live handles, and a stale child's late 'exit' must not
  // null that reference or fail handles it never owned.
  function onChildFailure(source, error) {
    if (child !== source) return;
    failAllLiveHandles('WATCH_WORKER_EXIT', error);
  }

  function onChildExit(source) {
    if (child !== source) return;
    child = null;
    failAllLiveHandles('WATCH_WORKER_EXIT', null);
  }

  function onMessage(message) {
    if (!message || typeof message !== 'object') return;
    const id = Number(message.id);
    if (message.op === 'unwatched') {
      handles.delete(id);
      counters.closed += 1;
      return;
    }
    const handle = handles.get(id);
    if (!handle) return; // late event/error for an id already closed (or failed) here
    if (message.op === 'event') {
      if (handle.closed) return;
      // A null filename means "this directory changed" — libuv has no name to give. Ask the
      // child to enumerate the directory (the I/O stays in the child, which is the reason this
      // client exists) and hand the owner the real names as ordinary events. A null is never
      // forwarded: every owner drops it, so forwarding one is a wake-up that reports nothing.
      if (message.filename == null) {
        counters.rescans += 1;
        post({ op: 'rescan', id: handle.id, eventType: message.eventType });
        return;
      }
      counters.eventsForwarded += 1;
      handle._listener(message.eventType, message.filename);
      return;
    }
    if (message.op === 'error') {
      handles.delete(id);
      handle.closed = true;
      counters.errors += 1;
      const error = new Error(message.message || `watch error ${message.code || ''}`);
      error.code = message.code || '';
      if (message.sync) error.syncAttach = true;
      handle.emit('error', error);
    }
  }

  function ensureChild() {
    if (child) return child;
    // Spawn shape copied from lib/claude-desktop-index-client.js:112-126 (the existing forked
    // child). `CTM_WATCH_CHILD=1` labels the role; `serialization:'json'` is exact for these
    // messages (plain strings/numbers). stdout is ignored and stderr inherited: the child's own
    // diagnostics belong in CTM's log.
    const created = forkFn(childPath, [], {
      env: { ...process.env, CTM_WATCH_CHILD: '1' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      serialization: 'json',
      execArgv: forkExecArgv('ctm.watchWorker', []),
    });
    created.on('message', onMessage);
    created.on('error', (error) => onChildFailure(created, error));
    created.on('exit', () => onChildExit(created));
    // fs.watch callers here all pass persistent:false; an unref'd child keeps that contract
    // (it never holds the process open on its own). The IPC channel is a separate handle and
    // must be unref'd too, or it alone keeps the event loop alive.
    if (unref) {
      if (typeof created.unref === 'function') created.unref();
      if (created.channel && typeof created.channel.unref === 'function') created.channel.unref();
    }
    child = created;
    return created;
  }

  function watch(dir, options, listener) {
    let callback = listener;
    if (typeof options === 'function') callback = options; // watch(dir, listener) call sites
    if (typeof callback !== 'function') throw new TypeError('watch(dir, options, listener): listener must be a function');
    nextId += 1;
    const handle = new WatchHandle(nextId, dir, callback);
    handle._client = api;
    handles.set(handle.id, handle);
    counters.opened += 1;
    ensureChild();
    post({ op: 'watch', id: handle.id, dir: String(dir) });
    return handle;
  }

  function _unwatch(handle) {
    handles.delete(handle.id);
    post({ op: 'unwatch', id: handle.id });
  }

  function close({ kill = true } = {}) {
    for (const handle of handles.values()) handle.closed = true;
    handles.clear();
    const current = child;
    child = null;
    if (current && kill) {
      try {
        current.kill('SIGKILL'); // a syscall, not a wait — never await the child
      } catch {
        /* expected: the child may already be reaped (exit/kill race); a kill of a dead pid is a no-op */
      }
    }
  }

  // The exit door. Synchronous, idempotent, sends no IPC message and never waits. A process
  // that is about to call process.exit() must not give the child a chance to run (its main thread
  // may be blocked inside a close()); the kernel reclaims its watchers.
  function killForExit() {
    for (const handle of handles.values()) handle.closed = true;
    handles.clear();
    const current = child;
    child = null;
    if (current) {
      try {
        current.kill('SIGKILL');
      } catch {
        /* expected: the child may already be gone; SIGKILL to a reaped pid is a no-op */
      }
    }
  }

  function stats() {
    return {
      live: handles.size,
      opened: counters.opened,
      closed: counters.closed,
      errors: counters.errors,
      childAlive: !!child,
      childPid: child ? Number(child.pid) || 0 : 0,
      eventsForwarded: counters.eventsForwarded,
      rescans: counters.rescans,
    };
  }

  const api = { watch, close, killForExit, stats, _unwatch, get _child() { return child; } };
  return api;
}

let defaultClient = null;

/**
 * The process-wide watch client. Lazily created on first use; the child itself starts on the
 * first `watch()` call, so requiring this module costs nothing.
 */
function getDefaultWatchClient() {
  if (!defaultClient) defaultClient = createWatchClient();
  return defaultClient;
}

module.exports = { createWatchClient, getDefaultWatchClient, DEFAULT_CHILD_PATH, DEFAULT_WORKER_PATH };
