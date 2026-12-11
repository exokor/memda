'use strict';

// The single seam loops use to write to the brain regardless of
// whether their process holds the brain open read-write (direct call) or
// read-only (routed through the brain owner via parent-brain-owner-client).
// See packages/agent/loops/ingest.js for the pattern this generalizes. Lives in
// loops/ (not lib/) because it requires brain.js directly, same as every
// other file under loops/ — lib/ may not import memda-level modules
// (dependency-lint's layer:shared-memda rule).

const brain = require('../brain');
const parentBrainOwner = require('../lib/parent-brain-owner-client');
const { getSharedBrainOwnerClient, unwrapBrainCallResult } = require('../lib/brain-owner-worker-client');
const customWrites = require('./brain-custom-writes');

// The route-decision write. Its SQL lives in
// llm/delegate-router.js (not brain.js), so it is registered here rather than in
// brain-custom-writes.js — the same seam, resolved the same way, with the same
// never-throws-into-the-launch contract as the helper-rules outcome row. A process that does not
// hold the brain read-write writes no row rather than failing a launch.
const localWrites = {
  helperRulesRecordRouteDecision: (payload) => require('../llm/delegate-router').recordRouteDecision(brain.getDb(), payload),
};

// No brain.js edits for this — better-sqlite3 exposes
// `.readonly` on the Database instance it opened (true for
// `initReadonlyDb()`'s `{ readonly: true }` open, false for `initDb()`'s
// read-write open), so this reads the module's own open state without a new
// brain.js export.
function canWrite() {
  return brain.isDbOpen() && !brain.getDb().readonly;
}

async function brainWrite(method, ...args) {
  // A handful of methods (e.g. commitThinkExtraction) are not brain.js
  // exports at all — they're multi-write batches that need ONE atomic
  // transaction regardless of which process runs them. Check the custom map
  // first so the RW path calls the SAME function the owner-routed path
  // reaches via brain-owner-worker.js's CUSTOM_BRAIN_CALLS.
  const custom = customWrites[method];
  const local = localWrites[method];
  if (typeof custom !== 'function' && typeof local !== 'function' && typeof brain[method] !== 'function') {
    throw new TypeError(`brainWrite: brain.${method} is not a function`);
  }
  // A local write runs on THIS process's own handle, so it is tried first: no cross-process hop and
  // no dependency on the owner-side whitelist when the brain is already open read-write here.
  if (local && canWrite()) return local(...args);
  if (parentBrainOwner.isAvailable()) {
    return await parentBrainOwner.brainCall(method, args);
  }
  const sharedOwner = getSharedBrainOwnerClient();
  if (sharedOwner) return unwrapBrainCallResult(await sharedOwner.brainCall(method, args));
  if (canWrite()) return custom ? custom(...args) : brain[method](...args);
  const err = new Error(`brainWrite: no writable brain and no brain owner available for ${method}`);
  err.code = 'MEMDA_BRAIN_WRITE_UNAVAILABLE';
  throw err;
}

module.exports = { brainWrite };
