'use strict';

// The scheduler's `backfill` job body, moved out of agent.js main() unchanged (main() sits at its
// function-size budget): one backfill.runOnce, one summary line when it did anything, and `_done` so the
// scheduler stops rescheduling a finished backfill.

async function runBackfillJob(opts = {}) {
  const backfill = require('./backfill');
  const result = await backfill.runOnce(opts);
  const parts = [];
  if (result.classified > 0) parts.push(`${result.classified} classified`);
  if (result.embedded > 0) parts.push(`${result.embedded} embedded`);
  if (result.entityLinked > 0) parts.push(`${result.entityLinked} entity-linked`);
  if (result.indexed > 0) parts.push(`${result.indexed} indexed`);
  if (result.noiseStripped > 0) parts.push(`${result.noiseStripped} noise-stripped`);
  if (parts.length > 0) console.log(`[memda] Backfill: ${parts.join(', ')}`);
  if (result.done) return { ...result, _done: true };
  return result;
}

module.exports = { runBackfillJob };
