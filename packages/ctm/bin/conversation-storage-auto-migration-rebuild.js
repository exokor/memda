'use strict';

// The BOOT migration's Memda rebuild, driven in bounded slices with a persisted resume cursor.
//
// The boot rebuild stays synchronous and pre-listener: nothing here defers work to after the
// HTTP listener binds. The resumable state machine itself is
// tools/conversation-storage-v2-rebuild-sliced.js; this is the boot-side driver around it,
// which (a) runs the whole pass on the caller's two handles, (b) stops at each page boundary,
// (c) hands every slice's cursor back to the caller so the run state can journal it, and (d) prints
// one greppable line per slice. Before the sliced driver the boot path made ONE unbounded call with no cursor,
// so a death mid-rebuild restarted at row zero.

const migration = require('../../../tools/conversation-storage-v2-migration');

// The boot slice budget, named rather than inlined so the one knob has one home. A caller may
// override it; the integration test drives `0` (= one page per call) to reach the resume path
// deterministically without a real sleep. Production passes nothing and gets 2000 ms, the same
// order as the worker op's registry-declared slice (workers/db-owner-worker/parts/02-run-op.js).
const REBUILD_SLICE_MS = 2000;

// The cursor phases, in order, as the state machine defines them
// (tools/conversation-storage-v2-rebuild-sliced.js REBUILD_PHASES). Restated here because that
// module exports only the state machine: the journal is operator-visible state, so an absent,
// malformed or unknown-phase cursor must read as "start from the top" (null) rather than be handed
// back to the state machine as an unknown phase.
//
// REVIEW NOTE: the brief asked to reuse bin/conversation-storage-reconcile.js's cursor validator
// (_sliceCursor) instead of restating the rule. That function is module-private and reconcile.js is
// not one of this task's owned files, so the rule lives here in one place; the state machine
// re-validates on entry, so an unrecognised phase degrades to a fresh pass either way.
const REBUILD_CURSOR_PHASES = new Set(['project', 'digest', 'prune', 'verify']);

function normalizeRebuildCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') return null;
  const phase = String(cursor.phase || '');
  if (!REBUILD_CURSOR_PHASES.has(phase)) return null;
  return { phase, afterKey: typeof cursor.afterKey === 'string' ? cursor.afterKey : '' };
}

// One greppable line per slice, mirroring the reconcile op's per-slice line
// (workers/db-owner-worker/parts/02-run-op.js `rebuild_slice`). `phase` is the cursor the next call
// would resume at; a completed pass has no cursor left because the verify phase is what just ran.
function _sliceLine(slice, elapsedMs) {
  const phase = slice?.done ? 'verify' : (normalizeRebuildCursor(slice?.cursor)?.phase ?? 'project');
  return `[conversation-migration] rebuild_memda_slice phase=${phase}`
    + ` batches=${Number(slice?.batches) || 0} ms=${elapsedMs}`;
}

// Returns the FINAL slice result — `{ ok, done: true, sourceCount, batches, comparison, ... }` —
// whose `ok` is the rebuild's verification verdict, exactly as an unsliced call does. Every earlier
// slice is progress: it calls `onSlice({ slice, slices, elapsedMs })` and the caller journals
// `slice.cursor` before the next call.
function rebuildMemdaSlices({
  ctmDb,
  memdaDb,
  batchLimit,
  sliceMs = REBUILD_SLICE_MS,
  cursor = null,
  onSlice = null,
  faultAfterSlices = null,
  writeLine = null,
} = {}) {
  const emit = typeof writeLine === 'function' ? writeLine : (line) => process.stderr.write(`${line}\n`);
  let nextCursor = normalizeRebuildCursor(cursor);
  let slices = 0;
  // The state machine's per-call counters describe THAT call only; a sliced pass is many calls. The
  // boot path's journal record and its `rebuild_memda rows={...}` line mean "what this run did" (the
  // pre-slice meaning), so they are summed here -- `preservedNativeCount` and `comparison` stay the
  // final slice's, which is the only one that observed them.
  const totals = { sourceCount: 0, batches: 0, prunedCtmCount: 0, preservedCtmCount: 0 };
  for (;;) {
    const startedAtMs = Date.now();
    const slice = migration.rebuildMemdaFromCtm(ctmDb, memdaDb, {
      batchLimit, sliceMs, cursor: nextCursor,
    });
    const elapsedMs = Math.max(0, Date.now() - startedAtMs);
    slices += 1;
    for (const key of Object.keys(totals)) totals[key] += Number(slice[key]) || 0;
    emit(_sliceLine(slice, elapsedMs));
    if (typeof onSlice === 'function') onSlice({ slice, slices, elapsedMs });
    if (Number(faultAfterSlices) === slices) {
      // The lib's fault-injection style (its `faultAfterBackfillBatches`): die AFTER this slice's
      // cursor has been journaled, so the next run has a real resume point to prove.
      const fault = new Error('injected migration fault after rebuild slice');
      fault.code = 'conversation_migration_injected_fault';
      throw fault;
    }
    // A cancelled slice is never a verdict: hand it back and let the caller fail closed rather than
    // re-issuing the same page forever. (The boot path passes no shouldCancel, so today this is
    // reachable only from a caller that does.)
    if (slice.cancelled || slice.done) return { ...slice, ...totals, slices };
    nextCursor = normalizeRebuildCursor(slice.cursor);
  }
}

// The lib's `rebuild_memda` boot step: it runs the sliced pass, journals the run state's `rebuild`
// record and fails closed on a failed verify. The lib keeps opening the two handles (its
// sqlite-writer surface is already registered in release/ownership-registry.json, so a new file with
// its own `new Database` would be an unregistered surface) and this step closes them.
//
// `options.rebuildSliceMs` is the one-page-per-slice seam the integration test drives with 0;
// production passes nothing and gets REBUILD_SLICE_MS. `options.faultAfterRebuildSlices` follows
// the lib's existing fault-injection style (faultAfterBackfillBatches / faultAfterPhase).
function runBootRebuildMemda({ ctmDb, memdaDb, batchLimit, options = {}, state, checkpoint }) {
  try {
    checkpoint('rebuild_memda');
    const rebuilt = rebuildMemdaSlices({
      ctmDb,
      memdaDb,
      batchLimit: Math.min(batchLimit, 2000),
      sliceMs: options.rebuildSliceMs == null ? undefined : Number(options.rebuildSliceMs),
      cursor: state.databases.memda?.rebuildCursor,
      faultAfterSlices: options.faultAfterRebuildSlices,
      onSlice: ({ slice }) => {
        // Journaled before the next slice runs, so a death between slices resumes here.
        state.databases.memda = { ...state.databases.memda, rebuildCursor: slice.cursor };
        checkpoint('rebuild_memda');
      },
    });
    state.databases.memda = { ...state.databases.memda, rebuild: migration.rebuildJournalRecord(rebuilt) };
    if (!rebuilt.ok) {
      throw Object.assign(new Error('Memda rebuild verification failed'), { code: 'conversation_migration_rebuild_failed' });
    }
    return rebuilt;
  } finally {
    try { ctmDb.close(); } catch { /* expected: best-effort handle close; the slice verdict or the thrown error already carries the outcome */ }
    try { memdaDb.close(); } catch { /* expected: best-effort handle close; the slice verdict or the thrown error already carries the outcome */ }
  }
}

module.exports = { REBUILD_SLICE_MS, rebuildMemdaSlices, runBootRebuildMemda };
