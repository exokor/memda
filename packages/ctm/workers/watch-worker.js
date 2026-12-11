'use strict';
/**
 * Watch worker — moved from a Node `Worker` thread to a forked
 * child PROCESS.
 *
 * Every `fs.watch()` directory handle CTM owns used to live on the main thread's libuv loop.
 * On macOS libuv serves all of them from ONE FSEventStream per `uv_loop_t`, and
 * `uv__fsevents_close` blocks the calling thread on `uv_sem_wait` until libuv's CF thread has
 * destroyed + recreated + `FSEventStreamStart`ed that stream with every remaining path
 * (src/unix/fsevents.c). With hundreds of directory watchers open, one `close()` costs up to
 * seconds of RPC to fseventsd, on the thread that also has to echo keystrokes and paint frames — an
 * incident sample had nearly every main-thread sample in
 * `HandleWrap::Close -> uv__fsevents_close -> uv_sem_wait`.
 *
 * That isolation is NOT free at exit if this file runs in a Node `Worker` thread: Node joins
 * every such thread synchronously inside `process.exit` (the exit-wedge design:
 * `Environment::stop_sub_worker_contexts -> Worker::JoinThread`), and the Worker environment's
 * teardown closes every handle one at a time — a multi-second stall locally, minutes against a
 * saturated fseventsd. A child PROCESS exits in ~10 ms at any N, because the
 * parent SIGKILLs it and the kernel reclaims its watchers with no per-handle close. Closes at
 * exit are free ONLY for that reason: never move this file back into a Worker
 * thread, and never let a `Worker` own an `fs.watch` handle.
 *
 * Protocol over the IPC channel (main → child):
 *   { op: 'watch',   id, dir }   create one non-recursive watcher (persistent:false — the same
 *                                contract the main thread's `fs.watch` callers used)
 *   { op: 'unwatch', id }        close + forget the handle, then ack (see below)
 *   { op: 'rescan',  id }        the main thread saw an event with NO filename ("this directory
 *                                changed"); enumerate the directory and post one event per entry, so
 *                                the owner is handed real filenames instead of a null it must drop.
 *                                Directory I/O stays HERE, in the child.
 *   { op: 'shutdown' }           stop processing; the parent SIGKILLs this process at exit
 * child → main:
 *   { op: 'event',   id, eventType, filename|null }  one raw fs.watch callback
 *   { op: 'error',   id, code, message, sync?: true } sync:true = `fs.watch` threw synchronously
 *                                (ENOENT and friends) — the owner must NOT schedule a reattach
 *                                timer for those, matching its old synchronous try/catch
 *   { op: 'unwatched', id }      the handle is closed; the main thread's close() already returned
 *
 * The filename is stringified (or null) so it survives JSON serialization.
 */
const fs = require('node:fs');

const handles = new Map(); // id -> fs.FSWatcher
const dirs = new Map(); // id -> directory, so a 'rescan' needs no path from the main thread
let shuttingDown = false;

function post(message) {
  if (!process.connected) return;
  try {
    process.send(message, () => {
      /* expected: the parent can exit (or close the channel) between the connected check and the
         send; nothing on this side owns CTM state, so a lost event is a lost event, never a crash */
    });
  } catch {
    /* expected: the channel is already closed when the parent tears this process down */
  }
}

function errorFields(error) {
  return {
    code: (error && error.code) || '',
    message: (error && error.message) || String(error),
  };
}

/**
 * An `fs.watch` event with no `filename` means only "this directory changed" — libuv omits the
 * name for some backends and for a rename inside a watched directory on macOS. Enumerate the
 * directory and post one normal event per entry, so the owner's filename filter sees the files that
 * actually changed instead of a null it drops. A directory that has gone away is not an error here:
 * libuv reports that on the watcher itself, through the 'error' listener below.
 *
 * `readdir`/`emit`/`dir` are injectable for the unit test (this file is a child process, so there is
 * no fd to hand the caller); production callers pass nothing.
 */
function rescanDir(id, eventType, { dir = dirs.get(id), readdir = fs.readdirSync, emit = post } = {}) {
  if (!dir || shuttingDown) return;
  let names;
  try {
    names = readdir(dir);
  } catch {
    return; // expected: the directory went away — the watcher's own 'error' path reports that
  }
  for (const name of names) emit({ op: 'event', id, eventType, filename: String(name) });
}

function attach(id, dir) {
  if (handles.has(id)) return;
  let handle;
  try {
    handle = fs.watch(dir, { persistent: false }, (eventType, filename) => {
      post({ op: 'event', id, eventType, filename: filename == null ? null : String(filename) });
    });
  } catch (error) {
    post({ op: 'error', id, sync: true, ...errorFields(error) });
    return;
  }
  dirs.set(id, dir);
  // A synchronous try/catch is NOT an 'error' listener. libuv
  // broadcasts one FSEventStreamStart failure (UV_EMFILE) to EVERY watcher in the loop, on the
  // async path — without this listener the EventEmitter would throw out of the callback.
  handle.on('error', (error) => {
    handles.delete(id);
    dirs.delete(id);
    try {
      handle.close();
    } catch {
      /* expected: an already-errored FSWatcher may throw again on close */
    }
    post({ op: 'error', id, ...errorFields(error) });
  });
  handles.set(id, handle);
}

function detach(id) {
  dirs.delete(id);
  const handle = handles.get(id);
  if (handle) {
    handles.delete(id);
    try {
      handle.close();
    } catch {
      /* expected: a handle whose 'error' listener already closed it may throw on the second close */
    }
  }
  post({ op: 'unwatched', id });
}

function onMessage(message) {
  if (shuttingDown || !message || typeof message !== 'object') return;
  if (message.op === 'watch') attach(Number(message.id), String(message.dir));
  else if (message.op === 'unwatch') detach(Number(message.id));
  else if (message.op === 'rescan') rescanDir(Number(message.id), message.eventType || 'rename');
  else if (message.op === 'shutdown') shuttingDown = true;
}

if (process.connected) process.on('message', onMessage);

// The parent went away without killing us (e.g. it was itself SIGKILLed): exit on our own rather
// than linger as an orphan. A graceful exit is cheap (this is a main-env exit, ~10 ms) — the
// per-handle closes are the ones the process reclaims for free.
process.on('disconnect', () => process.exit(0));

module.exports = { onMessage, rescanDir };
