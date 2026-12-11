'use strict';

// Lock-free liveness channel into the db-owner worker.
//
// The problem: every
// existing safety mechanism for the db-owner worker (the setTimeout deadline, the
// setInterval watchdog, the {type:'status'} postMessage reply) runs on the SAME
// event loop the synchronous better-sqlite3 calls block — so all of them go dark
// at exactly the moment they're needed. This module is the fix: a
// SharedArrayBuffer-backed counter that the worker writes with Atomics and the
// parent reads with Atomics. Neither side depends on the other's event loop being
// free to make progress on this channel.
//
// Precedent already in this codebase: the cancel flag written at
// lib/db-owner-worker-client.js (request()'s `cancelBuffer`) and read via
// `Atomics.load` in workers/db-owner-worker.js's `_taskCancelled` already crosses
// this exact boundary, just in the other direction (parent -> worker). This module
// mirrors that style for worker -> parent.
//
// Layout (Int32Array over the SharedArrayBuffer):
//   [0] beat        — monotonically incrementing counter; bumped by beat()/clear()
//   [1] opId        — numeric id of the active op (0 === genuinely idle)
//   [2] startedAtLo — Date.now() low 32 bits, stamped when the op became active
//   [3] startedAtHi — Date.now() high 32 bits
//
// startedAt is a 64-bit ms timestamp split across two Int32 lanes because Atomics
// only operates on 32-bit slots. Ordering is a seqlock: the writer stores
// startedAtHi, then startedAtLo, then opId, and bumps beat LAST — so a reader that
// observes a stable beat (same value before and after reading the other three
// lanes) is guaranteed to see a coherent (opId, startedAt) pair. The reader loads
// beat, then opId, then lo, then hi, then re-loads beat; if the two beat reads
// disagree, the writer raced the read mid-flight and the reader retries (bounded).
// This keeps the channel allocation-free and O(1) on both sides without a real
// lock, which matters because beat()/clear() run on the worker's op dispatch path.

const { DB_OWNER_OPS } = require('./db-owner-op-registry');

const FIELD_COUNT = 4;
const IDX_BEAT = 0;
const IDX_OPID = 1;
const IDX_STARTED_LO = 2;
const IDX_STARTED_HI = 3;
const MAX_READ_RETRIES = 8;
const TWO_POW_32 = 0x100000000;

// Both the worker and the parent `require('./db-owner-op-registry')` from the same
// checkout, so this mapping is computed identically (and deterministically, via
// Object.keys insertion order) on both sides without needing to transport it over
// the wire. 0 is reserved for "idle" and is never assigned to a real op.
const _opNames = Object.keys(DB_OWNER_OPS);
const _opIdByName = new Map(_opNames.map((name, i) => [name, i + 1]));
const _opNameById = new Map(_opNames.map((name, i) => [i + 1, name]));

function opIdForName(name) {
  return _opIdByName.get(String(name || '')) || 0;
}

function opNameForId(id) {
  const n = Number(id) || 0;
  if (n === 0) return '';
  return _opNameById.get(n) || `op#${n}`;
}

/**
 * @param {SharedArrayBuffer} [existingBuffer] Reuse an existing buffer (worker
 *   side, given the buffer transported via workerData). Omit to allocate a fresh
 *   one (parent side, at client construction time, before the worker exists).
 * @param {object} [options]
 * @param {() => number} [options.now=Date.now] Clock seam (tests inject a
 *   manual clock); production always uses the real Date.now.
 */
function createDbOwnerHeartbeat(existingBuffer = null, { now: clockNow = Date.now } = {}) {
  const buffer = existingBuffer || new SharedArrayBuffer(FIELD_COUNT * Int32Array.BYTES_PER_ELEMENT);
  const view = new Int32Array(buffer);

  // Worker side. O(1), allocation-free, safe on the hot dispatch path.
  function beat(opId) {
    const id = Number(opId) || 0;
    const now = clockNow();
    const hi = Math.floor(now / TWO_POW_32);
    const lo = now >>> 0;
    Atomics.store(view, IDX_STARTED_HI, hi);
    Atomics.store(view, IDX_STARTED_LO, lo);
    Atomics.store(view, IDX_OPID, id);
    Atomics.add(view, IDX_BEAT, 1);
  }

  // Worker side. The ONLY thing that may cause a reader to report "idle".
  function clear() {
    Atomics.store(view, IDX_STARTED_HI, 0);
    Atomics.store(view, IDX_STARTED_LO, 0);
    Atomics.store(view, IDX_OPID, 0);
    Atomics.add(view, IDX_BEAT, 1);
  }

  // Parent side (also safe to call from the worker itself, e.g. in tests).
  function read() {
    let beatValue = 0;
    let opId = 0;
    let lo = 0;
    let hi = 0;
    for (let attempt = 0; attempt < MAX_READ_RETRIES; attempt++) {
      const before = Atomics.load(view, IDX_BEAT);
      opId = Atomics.load(view, IDX_OPID);
      lo = Atomics.load(view, IDX_STARTED_LO);
      hi = Atomics.load(view, IDX_STARTED_HI);
      const after = Atomics.load(view, IDX_BEAT);
      beatValue = after;
      if (before === after) break; // stable read — before/after agree, no torn write
    }
    const startedAt = opId === 0 ? 0 : (hi * TWO_POW_32) + (lo >>> 0);
    const activeMs = startedAt > 0 ? Math.max(0, clockNow() - startedAt) : 0;
    return { beat: beatValue, opId, activeSince: startedAt, activeMs };
  }

  return { buffer, beat, clear, read };
}

module.exports = {
  createDbOwnerHeartbeat,
  opIdForName,
  opNameForId,
};
