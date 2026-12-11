'use strict';

// The COALESCING write
// machinery behind the pending-ask store's durable mirror, `<dataDir>/hub-bridge-pending.json`.
//
// Why this file exists: the store's callers fire and forget (`void persist()`), so the naive mirror —
// one chained write per call — queued one tmp+fsync+rename cycle PER ASK. The writer dedupes a retry burst to
// ONE row, but the burst still paid one fsync for every call, and the first caller to await the chain
// tail paid for all of them: in `tests/hub-bridge-refusal-audit.test.js` that produced > 30 s with no
// TAP output, and the launcher's post-test stall detector killed the file. The cure is a bound, not a
// bigger timeout.
//
// The bound, reaching the MIRROR: at most ONE snapshot WAITS behind the write in flight, and it
// is always the NEWEST. Each snapshot is a COMPLETE state, so dropping a superseded one loses nothing;
// a 1,000-deep burst therefore costs O(1) writes per write latency, not one write per call.
//
// This file is a LEAF: it requires nothing, and takes `writeFile` and `audit` as INJECTED arguments, so
// routing it beside its caller (lib/hub-bridge-pending.js) adds no reach to the require graph. It lives
// in its own module rather than inline so `createPendingStore` stays under its file-size budget
// (tools/file-size-lint.js); the machinery is unchanged, only its address is.

/**
 * The coalescing writer.
 *
 * @param {object} deps
 * @param {(payload: object) => Promise<unknown>} deps.writeFile the atomic write of ONE snapshot. The
 *                                              caller builds the payload; this module never inspects it.
 * @param {(row: object) => void} deps.audit    the caller's audit writer — one `pending_persist_failed`
 *                                              row per failed write.
 * @returns {{
 *   persist: (payload: object) => Promise<{ok:true}|{ok:false, error:Error}>,
 *   settled: () => Promise<unknown>,
 *   reset: () => void,
 * }}
 */
function createCoalescingWriter({ writeFile, audit }) {
  // Every write is chained, so two asks raised in one tick serialize instead of racing the same file.
  let writeChain = Promise.resolve();
  let queued = null; // {generation, payload}: the NEWEST snapshot not yet handed to the writer
  let draining = null; // the in-flight drain loop, or null when the chain is idle
  // Bumped by reset(): a snapshot queued before a reset must never be written after it. Each snapshot is
  // stamped with the generation at ENQUEUE time, and the drain loop SKIPS one whose stamp is now stale.
  let writeGeneration = 0;

  /**
   * The one drain loop: write whatever `queued` holds, newest-wins, until nothing is waiting. A snapshot
   * stamped with a generation older than the current one is VOID (a reset() happened after it was
   * queued) and is skipped. NEVER rejects — see persist()'s doc.
   * @returns {Promise<{ok:true}|{ok:false, error:Error}>}
   */
  async function drain() {
    let result = { ok: true };
    try {
      while (queued) {
        const next = queued;
        queued = null; // consumed — a call during the write re-queues the newer snapshot
        // A snapshot taken BEFORE a reset() is void: writing it after the reset would restore state the
        // reset deliberately discarded. A snapshot queued AFTER the reset is written normally.
        if (next.generation !== writeGeneration) continue;
        try {
          await writeFile(next.payload);
          result = { ok: true };
        } catch (error) {
          audit({
            kind: 'pending_persist_failed',
            ok: false,
            reason: String((error && error.code) || (error && error.message) || 'persist_failed').slice(0, 120),
          });
          result = { ok: false, error };
        }
      }
    } catch (error) {
      result = { ok: false, error }; // contained: this chain never rejects (see persist()'s doc)
    } finally {
      draining = null; // idle again BEFORE this promise settles, so the next call starts a new drain
    }
    return result;
  }

  /**
   * Queue ONE snapshot and return the promise the whole chain resolves through. The CALLER
   * snapshots at ENQUEUE time — the state this write is about is the state at the moment of the call.
   * At most one snapshot waits behind the write in flight and it is always the newest, so a burst
   * coalesces to O(1) writes. NEVER rejects — an ask stays live through a disk error and the failure is
   * REPORTed as an audit row — so a synchronous caller can fire it and move on.
   * @param {object} payload the complete state to mirror
   * @returns {Promise<{ok:true}|{ok:false, error:Error}>}
   */
  function persist(payload) {
    queued = { generation: writeGeneration, payload };
    // Start the drain on a MICROTASK (as the old chained write did), so `draining` is already non-null
    // before the first write is attempted: a persist() arriving mid-drain coalesces instead of starting a
    // second chain, and settled() covers every snapshot this call could have queued.
    if (!draining) {
      writeChain = Promise.resolve().then(drain);
      draining = writeChain;
    }
    return writeChain;
  }

  /** The promise every queued write resolves through (the store's `settled()` / tests' `flushPending`). */
  function settled() {
    return writeChain;
  }

  /**
   * A reset makes every snapshot taken BEFORE it void: drop the one that is queued but not yet handed to
   * the writer, and bump the generation so a drain ALREADY in flight skips any other stale snapshot.
   * Without this a reset could be followed by a write of the very state it discarded.
   *
   * The chain itself is NOT restarted: a write that is still in flight was enqueued BEFORE this reset,
   * and `settled()` must keep covering it. Dropping it here would let a caller that awaits a later flush
   * still observe that write's tmp sibling (the race tools/file-size-lint's sibling pins).
   */
  function reset() {
    queued = null;
    writeGeneration += 1;
    writeChain = writeChain.then(() => {}, () => {});
  }

  return { persist, settled, reset };
}

module.exports = { createCoalescingWriter };
