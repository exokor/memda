'use strict';

// How many requests this proxy is still carrying, and what it was carrying when
// it last stopped. Both truths live here on purpose -- the exit record is nothing but the counter read
// at exit, and a second copy of that number is exactly how the two would drift apart.

const fsp = require('node:fs/promises');
const path = require('node:path');

// The health probe is itself a request, so counting it would make the counter unobservable from the one
// surface that reports it (the probe would always see its own 1). Only these two status paths are
// exempt; every other path is counted, keep-alive or not.
const UNCOUNTED_PATHS = new Set(['/_health', '/_status']);

const EXIT_RECORD_VERSION = 1;

function _pathOf(url) {
  const raw = String(url || '');
  const cut = raw.indexOf('?');
  return cut === -1 ? raw : raw.slice(0, cut);
}

/**
 * The process's own in-flight stream counter.
 *
 * @param {{startedAt?: string}} [options] `startedAt` is overridable only so a test can pin it.
 */
function createStreamAccounting({ startedAt = new Date().toISOString() } = {}) {
  let openStreams = 0;
  // The loaded-code hash this process published, set ONCE after listen by
  // proxy-instance-record.publishInstanceRecord(). Read here so the /_health answer and the on-disk
  // record can never describe different code; null until then (a start that never binds publishes none).
  // `generation` and `draining` travel the same way -- the successor of a handoff is
  // generation N+1 and says so on /_health while its predecessor is still draining.
  let identity = null;
  // Step 7: the drain ends when this counter reaches zero, so the DECREMENT is what notifies --
  // there is no polling loop and no second copy of the count.
  const idleWaiters = new Set();

  function _notifyIdle() {
    const waiters = [...idleWaiters];
    idleWaiters.clear();
    for (const waiter of waiters) {
      try {
        waiter();
      } catch (err) {
        // REPORT: a drain waiter that throws is not the counter's problem; the drain deadline owns the
        // fallback, so the failure is worth one line and nothing else.
        process.stderr.write(`[model-proxy] drain waiter failed: ${(err && err.message) || 'unknown'}\n`);
      }
    }
  }

  return {
    /**
     * Count every request this server is still answering. An idle keep-alive SOCKET carries no request
     * and is never counted; a request is in flight until its response emits 'close' (whether it
     * completed, errored or was cut by the client).
     */
    track(server) {
      server.on('request', (req, res) => {
        if (UNCOUNTED_PATHS.has(_pathOf(req.url))) return;
        openStreams += 1;
        res.once('close', () => {
          openStreams -= 1;
          if (openStreams === 0) _notifyIdle();
        });
      });
    },
    count() {
      return openStreams;
    },
    snapshot() {
      return { openStreams, startedAt, identity };
    },
    /** The code this process loaded, published once; what /_health reports from. */
    setIdentity(next) {
      identity = next
        ? {
          closureHash: next.closureHash || null,
          closureFiles: Array.isArray(next.closureFiles) ? next.closureFiles : [],
          generation: Number.isSafeInteger(next.generation) && next.generation > 0 ? next.generation : 1,
          draining: next.draining === true,
        }
        : null;
    },
    /** The predecessor answers /_health with draining:true from here until it exits. */
    setDraining(value) {
      const current = identity || { closureHash: null, closureFiles: [], generation: 1, draining: false };
      identity = { ...current, draining: value === true };
    },
    /**
     * Step 7: called ONCE by the handoff drain, on the decrement that brings the count to zero.
     * @returns {Function} unsubscribe, so a drain that was already forced does not hold a callback
     */
    onIdle(callback) {
      idleWaiters.add(callback);
      return () => idleWaiters.delete(callback);
    },
  };
}

/**
 * The process-identity fields the `/_health` answer reports alongside its existing ones. The
 * count is read live, never cached, so the answer can never describe an earlier moment. `generation`
 * and `draining` come from the published identity (a handoff successor is generation N+1 and reports
 * `draining:true` while its predecessor drains); a process that published none reports today's
 * 1/false.
 */
function healthFields(accounting) {
  const snapshot = accounting.snapshot();
  const identity = snapshot.identity || {};
  return {
    pid: process.pid,
    generation: identity.generation || 1,
    protocol: 'proxy-v1',
    floor_version: 0,
    open_streams: snapshot.openStreams,
    draining: identity.draining === true,
    started_at: snapshot.startedAt,
    // What CTM compares against its own disk hash to decide adopt vs hand off.
    closure_hash: identity.closureHash || null,
    closure_files: identity.closureFiles || [],
  };
}

/**
 * The health fields merged into whatever JSON body the responder writes. The relay keeps
 * ownership of its own five fields (unchanged, names and types); this only adds what stream accounting owns, and a
 * non-JSON end (there is none today) is passed through untouched rather than guessed at.
 */
function withHealthFields(res, accounting) {
  const end = res.end.bind(res);
  res.end = (chunk, ...rest) => {
    let body;
    try {
      body = JSON.parse(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    } catch {
      return end(chunk, ...rest); // expected: only the health JSON body is augmented
    }
    return end(JSON.stringify({ ...body, ...healthFields(accounting) }), ...rest);
  };
  return res;
}

function exitRecordPath(dataDir) {
  return path.join(dataDir, 'oauth-proxy', 'last-exit.json');
}

/**
 * The previous exit, written once. Atomic (tmp + rename) and owner-only, so a concurrent reader
 * sees either the whole record or no record — never a half-written one. Async like the budget journals
 * beside it (request-budget-store.js): the proxy awaits the write before it exits, and the supervisor
 * reads it off the main thread.
 * @returns {Promise<object>} the record written
 */
async function writeExitRecord({ dataDir, reason, openStreams }) {
  const record = { v: EXIT_RECORD_VERSION, at: new Date().toISOString(), pid: process.pid, reason, openStreams };
  const target = exitRecordPath(dataDir);
  const tmp = `${target}.${process.pid}.tmp`;
  await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fsp.writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await fsp.rename(tmp, target);
  return record;
}

/**
 * @returns {Promise<object|null>} the recorded previous exit, or null when there is none to report. A
 * truncated or hand-edited record is reported as absent rather than thrown: it is evidence of nothing.
 */
async function readExitRecord({ dataDir }) {
  let raw;
  try {
    raw = await fsp.readFile(exitRecordPath(dataDir), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null; // expected: no previous exit was recorded
    throw err;
  }
  try {
    const record = JSON.parse(raw);
    return record && typeof record === 'object' ? record : null;
  } catch {
    return null; // expected: an unparseable record is not evidence; report it as absent
  }
}

/** One exit is reported once: the supervisor reads the record, then clears it. */
async function clearExitRecord({ dataDir }) {
  try {
    await fsp.rm(exitRecordPath(dataDir), { force: true });
  } catch (err) {
    // REPORT: a record that cannot be removed is stale truth on disk, which is worth a line.
    console.error(`[model-proxy] exit record not removed: ${(err && err.code) || 'unknown'}`);
  }
}

module.exports = {
  createStreamAccounting,
  healthFields,
  withHealthFields,
  writeExitRecord,
  readExitRecord,
  clearExitRecord,
  exitRecordPath,
};
