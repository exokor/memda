'use strict';

// One timing line per submitted prompt: where the time between the submit-prompt frame
// arriving and the prompt reaching the terminal went. Callbacks deep in the admission path
// (auth context, receipt reserve, read-pool lookups, record writes) add their phase through
// AsyncLocalStorage, so no signature changes are needed to thread the trace through.

const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

function run(meta, fn) {
  const trace = { meta, startedAt: Date.now(), phases: new Map() };
  return storage.run(trace, async () => {
    let result;
    try {
      result = await fn();
      return result;
    } finally {
      finish(trace, result);
    }
  });
}

function add(name, ms) {
  const trace = storage.getStore();
  if (!trace) return;
  const phase = trace.phases.get(name) || { ms: 0, count: 0 };
  phase.ms += ms;
  phase.count += 1;
  trace.phases.set(name, phase);
}

// Times fn() as phase `name` when it runs inside a trace; otherwise just calls it.
function time(name, fn) {
  if (!storage.getStore()) return fn();
  const startedAt = Date.now();
  let value;
  try {
    value = fn();
  } catch (error) {
    add(name, Date.now() - startedAt);
    throw error;
  }
  if (!value || typeof value.then !== 'function') {
    add(name, Date.now() - startedAt);
    return value;
  }
  return Promise.resolve(value).finally(() => add(name, Date.now() - startedAt));
}

function format(trace, result) {
  const totalMs = Date.now() - trace.startedAt;
  const phases = [...trace.phases].map(([name, { ms, count }]) => `${name}:${ms}${count > 1 ? `x${count}` : ''}`);
  const status = result && typeof result === 'object' ? (result.status || (result.ok ? 'ok' : 'denied')) : 'none';
  const reason = result && typeof result === 'object' ? (result.reason || result.code || '') : '';
  return `[prompt-admission] session=${String(trace.meta.sessionId || '').slice(0, 8)} `
    + `source=${trace.meta.source || 'unknown'} transport=${trace.meta.transport || 'unknown'} `
    + `${Number.isFinite(trace.meta.receivedAt) ? `preHandlerMs=${trace.startedAt - trace.meta.receivedAt} ` : ''}`
    + `totalMs=${totalMs} status=${status}${reason ? ` reason=${reason}` : ''} phases=${phases.join(',') || '-'}`;
}

function finish(trace, result) {
  try {
    console.log(format(trace, result));
  } catch { /* expected: the timing line is advisory and must never fail a submission */ }
}

module.exports = { run, time, format };
