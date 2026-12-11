'use strict';

// The session-read worker
// THREAD for the coordinator's box-DB replicas.
//
// WHY A WORKER. A replica `task-manager.db` can be multi-GB and the read is native better-sqlite3, so
// running it on the CTM main thread is exactly `bin/mainloop-sync-io-lint.js`'s block. The core
// (lib/box-replica-sessions.js `createReplicaSessionsCore`) opens the replica files read-only through
// the read-only opener and does all the SQL here; the main-thread client only forwards calls.
//
// Ops: `search` (a title match across every given box's replica), `page` (one session's items) and
// `find` (which box owns a session id, for a caller that does not know the box). The
// message protocol is `{ requestId, op, body }` in, `{ requestId, ok, result }` / `{ requestId,
// ok:false, error }` out. A worker is exempt from the main-thread lint by path (`workers/`).

const { parentPort, workerData } = require('node:worker_threads');

const { createReplicaSessionsCore } = require('../lib/box-replica-sessions');

/** Post one message to the main thread; a dead/absent port drops it (never a throw into the reply). */
function _post(message) {
  try {
    if (parentPort) parentPort.postMessage(message);
  } catch {
    /* expected: a port closed during shutdown drops the reply — the caller is going away too */
  }
}

/**
 * Apply one `{ op, body }` to `core`. Exported so a test can drive the exact dispatch the worker uses
 * without spawning a thread. The core never throws, but a surprise is reported as a serialized error
 * rather than killing the worker.
 */
function dispatchToSessions(core, op, body) {
  switch (String(op || '')) {
    case 'search': return core.search(body || {});
    case 'page': return core.page(body || {});
    case 'find': return core.find(body || {});
    default: return { ok: false, error_code: 'bad_op' };
  }
}

function _serializeError(error) {
  return { message: String((error && error.message) || error), code: String((error && error.code) || '') };
}

// Auto-start ONLY when loaded as a Worker (parentPort set). A `require` (the test) starts nothing.
if (parentPort) {
  const core = createReplicaSessionsCore({ dataDir: workerData && workerData.dataDir });
  parentPort.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    const requestId = message.requestId;
    Promise.resolve()
      .then(() => dispatchToSessions(core, message.op, message.body))
      .then(
        (result) => _post({ requestId, ok: true, result }),
        (error) => _post({ requestId, ok: false, error: _serializeError(error) }),
      );
  });
}

module.exports = { dispatchToSessions };
