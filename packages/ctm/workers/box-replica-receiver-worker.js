'use strict';

// The round-trip worker THREAD for the
// coordinator receiver.
//
// WHY A WORKER. The receiver core (lib/box-replica-receiver.js) does native SQLite work — `scanPages`
// spawns page-map Workers and reads a possibly multi-GB staging file, `PRAGMA quick_check` walks it, and
// `fs.copyFile(COPYFILE_FICLONE)` clones it — plus synchronous stat/rename. On the CTM main thread that
// is exactly `bin/mainloop-sync-io-lint.js`'s block. So the whole receiver object lives HERE, on a
// dedicated worker, and the main-thread client (lib/box-replica-receiver-client.js) only forwards calls
// and writes the one state row.
//
// THE PASS MAP PERSISTS ACROSS CALLS: the receiver is created ONCE per worker, so `begin`'s pass record
// (and its staging path) survives into the later `groups`/`pages`/`commit` messages. A worker that was
// restarted mid-pass loses the map — the later calls answer `pass_unknown`, the box treats that as a
// clean refusal and starts a fresh pass, and the abandoned staging file is swept by the new worker's
// first `begin` (or left for `sweepExpired`).
//
// A WORKER IS EXEMPT FROM THE MAIN-THREAD LINT by path (`workers/` is not walked). The message protocol
// is `{ requestId, op, body }` in, `{ requestId, ok, result }` / `{ requestId, ok:false, error }` out.

const { parentPort, workerData } = require('node:worker_threads');

const { createReplicaReceiver } = require('../lib/box-replica-receiver');

/** Post one message to the main thread; a dead/absent port drops it (never a throw into the reply). */
function _post(message) {
  try {
    if (parentPort) parentPort.postMessage(message);
  } catch {
    /* expected: a port closed during shutdown drops the reply — the caller is going away too */
  }
}

/**
 * Apply one `{ op, body }` to `receiver`. Exported so a test can drive the exact dispatch the worker
 * uses without spawning a thread. An unknown op answers `{ error_code: 'bad_op' }`; the core never
 * throws, but a surprise is reported as a serialized error rather than killing the worker.
 */
async function dispatchToReceiver(receiver, op, body) {
  switch (String(op || '')) {
    case 'begin': return receiver.begin(body || {});
    case 'groups': return receiver.groups(body || {});
    case 'pages': return receiver.pages(body || {});
    case 'commit': return receiver.commit(body || {});
    case 'sweep': return { removed: (await receiver.sweepExpired()) };
    default: return { ok: false, error_code: 'bad_op' };
  }
}

function _serializeError(error) {
  return { message: String((error && error.message) || error), code: String((error && error.code) || '') };
}

// Auto-start ONLY when loaded as a Worker (parentPort set). A `require` (the test) starts nothing.
if (parentPort) {
  const receiver = createReplicaReceiver({ dataDir: workerData && workerData.dataDir });
  parentPort.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    const requestId = message.requestId;
    Promise.resolve()
      .then(() => dispatchToReceiver(receiver, message.op, message.body))
      .then(
        (result) => _post({ requestId, ok: true, result }),
        (error) => _post({ requestId, ok: false, error: _serializeError(error) }),
      );
  });
}

module.exports = { dispatchToReceiver };
