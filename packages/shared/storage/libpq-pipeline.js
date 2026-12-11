'use strict';

// `packages/shared/storage` must stay LOADABLE outside an installed dependency tree -- a payload copy, a
// bare `git worktree` export, a shell-only tree. index.js documents the whole facade as
// "load-safe without it [pg]", and every other third-party import in this directory is lazy for
// the same reason: schema-port.js's loadPgPool/loadDatabase and pg-backend.js's
// `const { Pool } = require('pg'); // lazy: only when Postgres is enabled`.
//
// This module is loaded unconditionally by pg-backend.js (line 9), so a top-level
// `require('pg/lib/utils')` here would break that contract for every consumer of the facade: a
// payload/module tree with no reachable node_modules fails the whole storage closure with
// `Cannot find module 'pg/lib/utils'` at LOAD time. The pipeline is only ever exercised when
// Postgres is enabled -- at which point `pg` is installed -- so its one pg internal is resolved
// on first use, never at module load.
let prepareValueImpl = null;

function prepareValue(value) {
  if (!prepareValueImpl) ({ prepareValue: prepareValueImpl } = require('pg/lib/utils'));
  return prepareValueImpl(value);
}

const PIPELINE_OK = new Set(['PGRES_COMMAND_OK', 'PGRES_TUPLES_OK', 'PGRES_EMPTY_QUERY']);

function normalizeLibpqValue(value) {
  const prepared = prepareValue(value);
  if (prepared == null) return null;
  if (Buffer.isBuffer(prepared)) return `\\x${prepared.toString('hex')}`;
  return String(prepared);
}

function pipelineError(pq, fallback) {
  let message = '';
  try {
    message = pq.resultErrorMessage() || pq.errorMessage() || '';
  } catch {
    /* expected: pq may already be torn down when this runs from a connect/pipeline-mode
       failure path; the caller-supplied `fallback` string covers the message either way */
  }
  const error = new Error(String(message || fallback || 'libpq pipeline failed').trim());
  error.code = 'STORAGE_LIBPQ_PIPELINE';
  return error;
}

class LibpqPipelineConnection {
  constructor({ url, PQ, timeoutMs }) {
    this._url = url;
    this._PQ = PQ;
    this._timeoutMs = timeoutMs;
    this._pq = null;
    this._connecting = null;
  }

  async execute(statements) {
    const pq = await this._connect();
    try {
      for (const statement of statements) {
        const values = (statement.values || []).map(normalizeLibpqValue);
        if (!pq.sendQueryParams(statement.text, values)) {
          throw pipelineError(pq, 'libpq rejected a pipelined query');
        }
      }
      if (!pq.pipelineSync()) {
        throw pipelineError(pq, 'libpq could not establish a pipeline sync point');
      }
      await this._flush(pq);
      await this._drain(pq);
    } catch (error) {
      this._discard();
      throw error;
    }
  }

  async close() {
    if (this._connecting) {
      try {
        await this._connecting;
      } catch {
        /* expected: _connect() already rejects this same promise to its own caller;
           close() only needs the in-flight attempt to settle before discarding */
      }
    }
    this._discard();
  }

  async _connect() {
    if (this._pq && this._pq.connected) return this._pq;
    if (this._connecting) return this._connecting;
    this._connecting = new Promise((resolve, reject) => {
      const pq = new this._PQ();
      pq.connect(this._url, (error) => {
        if (error) {
          try {
            pq.finish();
          } catch {
            /* expected: pq.finish() on a handle that never fully connected can throw;
               the real failure is `error`, already passed to reject() below */
          }
          reject(error);
          return;
        }
        try {
          if (!pq.pipelineModeSupported()) {
            throw new Error('installed libpq client does not support pipeline mode');
          }
          if (!pq.enterPipelineMode()) {
            throw pipelineError(pq, 'libpq could not enter pipeline mode');
          }
          pq.setNonBlocking(true);
          this._pq = pq;
          resolve(pq);
        } catch (pipelineModeError) {
          try {
            pq.finish();
          } catch {
            /* expected: same teardown-after-failure as the connect-error branch above;
               pipelineModeError is the real cause and is rejected below */
          }
          reject(pipelineModeError);
        }
      });
    }).finally(() => {
      this._connecting = null;
    });
    return this._connecting;
  }

  async _flush(pq) {
    for (;;) {
      const state = pq.flush();
      if (state === 0) return;
      if (state < 0) throw pipelineError(pq, 'libpq pipeline flush failed');
      await new Promise((resolve) => pq.writable(resolve));
    }
  }

  _drain(pq) {
    return new Promise((resolve, reject) => {
      let firstError = null;
      let settled = false;
      let timer = null;
      let pollTimer = null;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (pollTimer) clearInterval(pollTimer);
        pq.removeListener('readable', onReadable);
        try {
          pq.stopReader();
        } catch {
          /* expected: this finish() runs unconditionally on every path (timeout, sync point,
             or read error); a reader that's already stopped throws harmlessly here and the
             real outcome is still delivered via reject/resolve on the next two lines */
        }
        if (error) reject(error);
        else resolve();
      };
      const onReadable = () => {
        try {
          if (!pq.consumeInput()) throw pipelineError(pq, 'libpq pipeline read failed');
          while (!pq.isBusy()) {
            if (!pq.getResult()) break;
            const status = pq.resultStatus();
            if (status === 'PGRES_FATAL_ERROR' && !firstError) {
              firstError = pipelineError(pq);
            } else if (status === 'PGRES_PIPELINE_ABORTED' && !firstError) {
              firstError = pipelineError(pq, 'libpq pipeline aborted');
            } else if (status === 'PGRES_PIPELINE_SYNC') {
              finish(firstError);
              return;
            } else if (!PIPELINE_OK.has(status) && !firstError) {
              firstError = pipelineError(pq, `unexpected libpq result status ${status}`);
            }
          }
        } catch (error) {
          finish(error);
        }
      };
      timer = setTimeout(() => {
        const error = new Error(`libpq pipeline timed out after ${this._timeoutMs}ms`);
        error.code = 'STORAGE_LIBPQ_PIPELINE_TIMEOUT';
        finish(error);
      }, this._timeoutMs);
      timer.unref?.();
      pq.on('readable', onReadable);
      pq.startReader();
      // node-libpq's libuv watcher can miss a wakeup around a fully-buffered
      // pipeline response. Its upstream pipeline tests poll consumeInput too.
      pollTimer = setInterval(onReadable, 2);
      pollTimer.unref?.();
      onReadable();
    });
  }

  _discard() {
    const pq = this._pq;
    this._pq = null;
    if (!pq) return;
    try {
      pq.stopReader();
    } catch {
      /* expected: _discard() is unconditional teardown after execute() already threw or
         close() was called; a reader that isn't running throws harmlessly */
    }
    try {
      pq.finish();
    } catch {
      /* expected: same unconditional-teardown reasoning as stopReader() above — finish()
         on a connection libpq already tore down (e.g. after a fatal pipeline error) throws
         harmlessly and _discard() has no result channel to report it through */
    }
  }
}

class LibpqPipelinePool {
  constructor({
    url,
    PQ,
    size = 2,
    timeoutMs = 15000,
  } = {}) {
    if (!url) throw new Error('LibpqPipelinePool requires a connection url');
    if (typeof PQ !== 'function') throw new Error('LibpqPipelinePool requires the libpq binding');
    const laneCount = Math.max(1, Math.min(16, Math.trunc(Number(size) || 2)));
    const queryTimeout = Math.max(100, Math.min(120000, Math.trunc(Number(timeoutMs) || 15000)));
    this._lanes = Array.from({ length: laneCount }, () => ({
      pending: 0,
      tail: Promise.resolve(),
      connection: new LibpqPipelineConnection({ url, PQ, timeoutMs: queryTimeout }),
    }));
    this._closed = false;
  }

  execute(statements) {
    if (this._closed) return Promise.reject(new Error('libpq pipeline pool is closed'));
    if (!Array.isArray(statements) || statements.length < 2) {
      return Promise.reject(new Error('libpq pipeline requires at least two statements'));
    }
    const lane = this._lanes.reduce((best, current) => (
      current.pending < best.pending ? current : best
    ));
    lane.pending += 1;
    const result = lane.tail.then(() => lane.connection.execute(statements));
    // This catch only keeps the lane's internal serialization chain alive after a failed
    // call — the actual error is NOT swallowed here, it's delivered to the real caller via
    // the `result` promise returned below. Without this, one failed statement would poison
    // every later call queued on the same lane with an unrelated rejection.
    lane.tail = result.catch(() => { /* expected: real error already delivered via `result` above; this only keeps the lane chain alive */ }).finally(() => {
      lane.pending -= 1;
    });
    return result;
  }

  async close() {
    this._closed = true;
    await Promise.all(this._lanes.map(async (lane) => {
      try {
        await lane.tail;
      } catch {
        /* expected: lane.tail's own rejection is already a no-op (see execute() above) and
           any real error was already delivered to its original caller via `result`; close()
           just needs the lane's queue drained before closing the underlying connection */
      }
      await lane.connection.close();
    }));
  }
}

function loadOptionalLibpq() {
  try {
    return require('libpq');
  } catch {
    return null;
  }
}

function createOptionalLibpqPipelinePool(options = {}) {
  const PQ = options.PQ || loadOptionalLibpq();
  if (!PQ) return null;
  return new LibpqPipelinePool({ ...options, PQ });
}

module.exports = {
  LibpqPipelinePool,
  createOptionalLibpqPipelinePool,
  loadOptionalLibpq,
  normalizeLibpqValue,
};
