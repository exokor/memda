'use strict';

const { createSessionAggregateRuntime } = require('./aggregate-runtime');
const { rehydrateSessionAggregateState } = require('./aggregate-state');
const { projectSessionRuntimeProjectionV1 } = require('./projection');

function createSessionRuntimeRegistry() {
  const runtimes = new Map();

  function build(sessionId, initialState = null) {
    return createSessionAggregateRuntime({
      sessionId,
      initialState,
    });
  }

  function getOrCreate(sessionId, options = {}) {
    const id = String(sessionId || '');
    if (!id) throw new Error('SessionRuntimeRegistry requires sessionId');
    if (!runtimes.has(id)) runtimes.set(id, build(id, options.initialState || null));
    return runtimes.get(id);
  }

  function dispatchSync(sessionId, event) {
    const id = String(sessionId || '');
    return getOrCreate(id).dispatchSync({ ...event, sessionId: id });
  }

  function preview(sessionId, event) {
    const id = String(sessionId || '');
    return getOrCreate(id).preview({ ...event, sessionId: id });
  }

  function rehydrate(sessionId, snapshot) {
    const id = String(sessionId || '');
    const state = rehydrateSessionAggregateState(snapshot);
    if (state.sessionId !== id) throw new Error('SessionRuntimeRegistry rehydrate session mismatch');
    const runtime = build(id, state);
    runtimes.set(id, runtime);
    return runtime;
  }

  function projection(sessionId) {
    const runtime = runtimes.get(String(sessionId || ''));
    return runtime ? projectSessionRuntimeProjectionV1(runtime.snapshot()) : null;
  }

  function snapshot(sessionId) {
    const runtime = runtimes.get(String(sessionId || ''));
    return runtime ? runtime.snapshot() : null;
  }

  function remove(sessionId) {
    return runtimes.delete(String(sessionId || ''));
  }

  function diagnostics(sessionId) {
    return Object.freeze({ registry: status(), projection: projection(sessionId) });
  }

  function status() {
    let desiredObligations = 0;
    for (const runtime of runtimes.values()) {
      const diagnostic = runtime.diagnostics();
      desiredObligations += diagnostic.desiredObligations;
    }
    return Object.freeze({
      schemaVersion: 2,
      runtimeCount: runtimes.size,
      desiredObligations,
    });
  }

  return Object.freeze({
    diagnostics, dispatchSync, getOrCreate, preview, projection, rehydrate, remove, snapshot, status,
  });
}

module.exports = { createSessionRuntimeRegistry };
