'use strict';

// Backfill phase that embeds active knowledge rows with no vector for the
// ACTIVE embedding model. Split out of backfill.js (file-size ratchet); backfill.js passes in its
// write helpers so owner routing / write-lock retry stay in one place.

const { listUnembeddedKnowledge } = require('../brain/knowledge-search');
const backfillEmbedV2 = require('../embeddings/backfill-embed-v2'); // The one batch resolver

const KV_CURSOR = 'backfill:embed-knowledge:cursor'; // integer knowledge rowid, as a string
const BATCH = 500;
const MAX_BATCHES_PER_TICK = 5;

function createKnowledgeBackfill({ brain, getEmbeddings, retryWrite, setKv, isProviderReady, telemetry }) {
  // Cursor is the integer rowid (monotonic for inserts; the UUID ids the memory cursor compares are
  // not ordered by insertion). The NOT EXISTS predicate only finds rows ABOVE the cursor, so the cursor goes
  // back to 0 on a model change and when a pass ends with unembedded rows left below it (a null vector, a
  // reused rowid); that second reset needs stored rows since the last reset, so rows that never embed do not
  // loop. Returns rows stored.
  let progressSinceReset = true;
  async function resetCursor() {
    await setKv('backfill-embed-knowledge-cursor-reset', KV_CURSOR, '0');
    progressSinceReset = true;
  }

  async function embedKnowledgeBatch() {
    const embeddings = getEmbeddings();
    if (!embeddings || !embeddings.isAvailable()) return 0;
    const activeModel = embeddings.getEmbeddingModel();
    if (!activeModel) return 0;

    const cursor = Number(brain.getKv(KV_CURSOR)) || 0;
    const batch = listUnembeddedKnowledge(brain.getDb(), { cursor, model: activeModel, limit: BATCH });
    if (batch.length === 0) {
      if (cursor > 0 && progressSinceReset) {
        // Probe once per bout of progress: an empty probe also clears the flag, so idle ticks cost nothing.
        progressSinceReset = false;
        if (listUnembeddedKnowledge(brain.getDb(), { cursor: 0, model: activeModel, limit: 1 }).length > 0) { await resetCursor(); progressSinceReset = false; }
      }
      return 0;
    }

    // The whole batch resolves through the one content-addressed resolver —
    // a hit links, a legacy row is adopted, and only the distinct misses reach the provider.
    // A blank row never leaves the process (embeddingInput answers null and it is counted).
    const result = await backfillEmbedV2.embedEntities('knowledge', batch);
    // provider-level outage: keep the cursor so the same rows are retried next tick.
    if (result.providerFailed) return 0;
    await setKv('backfill-embed-knowledge-cursor', KV_CURSOR, String(batch[batch.length - 1].rid));
    if (result.linked > 0) progressSinceReset = true;
    return result.linked;
  }

  // Up to MAX_BATCHES_PER_TICK batches; failures are logged, never thrown. Independent of the
  // memory phase's gate and of the memory `backfill:done` flag.
  async function runPhase() {
    const embeddings = getEmbeddings();
    let total = 0;
    if (!embeddings || !embeddings.isAvailable() || !(await isProviderReady())) return total;
    for (let b = 0; b < MAX_BATCHES_PER_TICK; b++) {
      try {
        const n = await embedKnowledgeBatch();
        total += n;
        if (n < BATCH) break;
        await new Promise((r) => setImmediate(r));
      } catch (err) {
        console.error('[backfill] Knowledge embedding error:', err.message);
        telemetry.trackError('backfill-embed-knowledge', err);
        break;
      }
    }
    if (total > 0) console.log(`[backfill] Embedded ${total} knowledge rows this tick`);
    return total;
  }

  // The inert (done) path still embeds knowledge: the memory done flag says nothing about it.
  async function withInertResult(result) {
    result.embeddedKnowledge = await runPhase();
    return result;
  }

  return { embedKnowledgeBatch, resetCursor, runPhase, withInertResult };
}

module.exports = createKnowledgeBackfill;
