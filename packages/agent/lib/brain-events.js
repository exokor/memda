'use strict';

/**
 * brain-events.js — the SCC cut.
 *
 * Before this module existed, llm/, skills/, tools/, embeddings.js, and
 * loops/loop-directives.js each lazily `require('../brain')` (or `require('./brain')`)
 * to reach the db handle or a handful of brain functions (getKv/setKv/getOwnerName/
 * insertMemory/...). Those 11 in-edges made brain.js the hub of a 43-node require-graph
 * SCC (the prescribed cut, never built).
 *
 * This is the one legal seam back into brain.js. brain.js calls setDbAccessor() and
 * setBrainCapabilities() exactly once, at the end of its own module body (after
 * module.exports is assigned) — see brain.js's closing lines. Every other module that
 * needs the db handle or a brain function goes through getDb() / getBrainCapabilities() /
 * brainProxy from here, never `require('../brain')` again. The
 * "llm/skills/tools must not require brain.js" rule in lint/dependency-rules.json seals it.
 *
 * Both accessors throw loudly if read before brain.js has set them — a silent null would
 * just move the SCC's failure mode from "cycle" to "undefined is not a function" three
 * files away.
 */

const EventEmitter = require('events');

// Event side of the prescribed cut. No emit call sites are wired yet (this change's
// scope is the in-edge cut); the events are named here so a future change can convert a
// polling in-edge into a subscription without inventing a second event bus.
const brainEvents = new EventEmitter(); // events: 'memory-written', 'model-updated', ...

let _dbAccessor = null;

function setDbAccessor(fn) {
  _dbAccessor = fn;
}

function getDb(opts) {
  if (!_dbAccessor) {
    throw new Error(
      'brain-events: getDb() called before setDbAccessor() — brain.js must call setDbAccessor() at init (see brain.js\'s closing lines)'
    );
  }
  return _dbAccessor(opts);
}

// Some in-edge consumers need more than the db handle — getKv/setKv/getOwnerName/
// insertMemory/listModelProviders/... — rather than inventing a bespoke DI seam per
// consumer, brain.js injects its own module.exports object here once at init.
let _capabilities = null;

function setBrainCapabilities(obj) {
  _capabilities = obj;
}

function getBrainCapabilities() {
  if (!_capabilities) {
    throw new Error(
      'brain-events: getBrainCapabilities() called before setBrainCapabilities() — brain.js must call it at init (see brain.js\'s closing lines)'
    );
  }
  return _capabilities;
}

// Lazy proxy: `const brain = require('./brain-events').brainProxy` behaves like the
// old `const brain = require('../brain')` at every call site (brain.js's exports are plain
// functions closed over module-scope state, not methods needing `this`, so re-reading them
// off the capabilities object through a Proxy is safe) — but it resolves through
// getBrainCapabilities() on first property access instead of at require time, so it's safe
// to sit behind a top-level `const brain = ...` even when this module loads before brain.js
// has initialized.
const brainProxy = new Proxy({}, {
  get(_target, prop) {
    return getBrainCapabilities()[prop];
  },
  has(_target, prop) {
    return prop in getBrainCapabilities();
  },
});

module.exports = {
  brainEvents,
  setDbAccessor,
  getDb,
  setBrainCapabilities,
  getBrainCapabilities,
  brainProxy,
};
