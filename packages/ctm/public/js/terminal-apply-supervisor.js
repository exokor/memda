(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TerminalApplySupervisor = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createRevisionRepairBudget() {
    const revisions = new Map();
    return {
      admit(sessionId, revision) {
        const key = String(sessionId);
        const value = Number(revision) || 0;
        if (revisions.get(key) === value) return false;
        revisions.set(key, value);
        return true;
      },
      detach(sessionId) { revisions.delete(String(sessionId)); },
    };
  }

  function createTerminalApplySupervisor(options) {
    const opts = options || {};
    let generation = Math.max(1, Number(opts.initialGeneration) || 1);
    let state = 'idle';
    let reason = '';
    const maxDepth = Math.max(2, Number(opts.maxDepth) || 32);
    // Local maintenance is also an xterm writer.  Keep it under this one
    // supervisor rather than letting each caller guess whether a frame is live.
    const maxMutationDepth = Math.max(1, Number(opts.maxMutationDepth) || maxDepth);
    let mutations = newMutationQueueState();
    let mutationEpoch = 1;

    function newMutationQueueState() {
      return {
        rows: [], running: false, current: null,
        totals: { accepted: 0, executed: 0, coalesced: 0, rejected: 0, dropped: 0, errors: 0 },
      };
    }

    function reportMutationError(error, row) {
      mutations.totals.errors += 1;
      try { row.onError?.(error, { kind: row.kind }); } catch (callbackError) { /* expected: error reporting must not re-enter the writer */ }
      try { opts.onMutationError?.(error, { kind: row.kind }); } catch (reportError) { /* expected: error reporting must not re-enter the writer */ }
    }

    function executeMutation(row) {
      const scheduledEpoch = mutationEpoch;
      mutations.running = true;
      mutations.current = row;
      let result;
      try {
        result = row.fn();
      } catch (error) {
        reportMutationError(error, row);
        mutations.running = false;
        mutations.current = null;
        return { ok: false, pending: false };
      }
      if (result && typeof result.then === 'function') {
        if (row.async !== true) {
          const error = new Error('terminal local mutation must declare async completion');
          reportMutationError(error, row);
          mutations.running = false;
          mutations.current = null;
          return { ok: false, pending: false };
        }
        Promise.resolve(result).then(
          () => {
            if (mutationEpoch === scheduledEpoch && mutations.current === row) {
              mutations.totals.executed += 1;
            }
          },
          error => {
            if (mutationEpoch === scheduledEpoch && mutations.current === row) {
              reportMutationError(error, row);
            }
          },
        ).finally(() => {
          if (mutationEpoch !== scheduledEpoch || mutations.current !== row) return;
          mutations.running = false;
          mutations.current = null;
          drainMutationQueue();
        });
        return { ok: true, pending: true };
      }
      mutations.totals.executed += 1;
      mutations.running = false;
      mutations.current = null;
      return { ok: true, pending: false, value: result };
    }

    function drainMutationQueue() {
      if (mutations.running) return false;
      let drained = false;
      while (mutations.rows.length && !mutations.running) {
        executeMutation(mutations.rows.shift());
        drained = true;
      }
      return drained;
    }

    function abortRunningMutation(reasonValue) {
      if (!mutations.running || !mutations.current) return 0;
      const row = mutations.current;
      mutationEpoch += 1;
      mutations.current = null;
      mutations.running = false;
      mutations.totals.dropped += 1;
      try { row.onDrop?.(String(reasonValue || 'dropped')); } catch (error) { /* expected: drop cleanup is best effort */ }
      return 1;
    }

    function dropMutationQueue(reasonValue) {
      const rows = mutations.rows.splice(0);
      const dropped = rows.length + abortRunningMutation(reasonValue);
      mutations.totals.dropped += rows.length;
      for (const row of rows) {
        try { row.onDrop?.(String(reasonValue || 'dropped')); } catch (error) { /* expected: drop cleanup is best effort */ }
      }
      return dropped;
    }

    function runMutation(kind, fn, options) {
      const name = String(kind || 'local');
      const mutationOptions = options || {};
      if (typeof fn !== 'function') return { executed: false, queued: false, reason: 'invalid-mutation' };
      const entry = {
        kind: name,
        fn,
        async: mutationOptions.async === true,
        onDrop: typeof mutationOptions.onDrop === 'function' ? mutationOptions.onDrop : null,
        onError: typeof mutationOptions.onError === 'function' ? mutationOptions.onError : null,
      };
      if (!mutations.running && mutations.rows.length === 0) {
        const result = executeMutation(entry);
        return result.ok
          ? { executed: true, queued: false, pending: result.pending === true, value: result.value }
          : { executed: false, queued: false, reason: 'mutation-error' };
      }
      const existing = mutationOptions.coalesce === true
        ? mutations.rows.find((row) => row.kind === name)
        : null;
      if (existing) {
        existing.fn = entry.fn;
        existing.async = entry.async;
        existing.onDrop = entry.onDrop;
        existing.onError = entry.onError;
        mutations.totals.coalesced += 1;
        return { executed: false, queued: true, coalesced: true };
      }
      if (mutations.rows.length >= maxMutationDepth) {
        mutations.totals.rejected += 1;
        return { executed: false, queued: false, reason: 'mutation-depth' };
      }
      mutations.rows.push(entry);
      mutations.totals.accepted += 1;
      return { executed: false, queued: true };
    }

    function mutationSnapshot() {
      return {
        queued: mutations.rows.length,
        running: mutations.running,
        currentKind: String(mutations.current?.kind || ''),
        maxDepth: maxMutationDepth,
        totals: { ...mutations.totals },
      };
    }

    // detachQueue() is the dispose-path user (public/js/terminal/runtime-12.js
    // _disposeTerminalRenderer): there is no frame-admission queue left to reset (this
    // supervisor never had a production frame-admission entry point), so all that is left
    // to do on detach is drop whatever local mutation is queued/running.
    function detachQueue() {
      dropMutationQueue('detached');
    }

    // reset() is the bootstrap-reset non-frame user (index.html's
    // terminal-bootstrap call site) in the keep-list.
    function reset(input) {
      const row = input || {};
      detachQueue();
      state = 'idle';
      const requestedGeneration = Number(row.generation);
      generation = Math.max(generation + 1, Number.isFinite(requestedGeneration) ? requestedGeneration : 0);
      reason = String(row.reason || '');
      return { state, generation, reason };
    }

    function snapshot() {
      return {
        state,
        generation,
        seq: 0,
        reason,
        candidatePresent: false,
        candidateGeneration: 0,
        candidateSwapped: false,
        currentAgeMs: 0,
        candidateAgeMs: 0,
        currentRecovery: false,
      };
    }

    return {
      reset,
      snapshot,
      runMutation,
      detachQueue,
      mutationSnapshot,
    };
  }

  return { createTerminalApplySupervisor, createRevisionRepairBudget };
});
