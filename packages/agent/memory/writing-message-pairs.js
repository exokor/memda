'use strict';

// The WHOLE-MESSAGE
// layer, beside the sentence layer.
//
// The sentence layer (memory/writing-pairs.js) is unchanged. This module adds a second unit: a
// MESSAGE PAIR is (content brief -> the owner's whole cleaned message). The neutral side is an
// LLM-written list of the message's facts, asks and decisions -- no greeting, closing, wording or
// formatting copied. It teaches whole-message form (paragraphing, openers, closers), which a
// sentence slice cannot.
//
// Every number, date, name token and URL of the original must survive into the brief, checked by
// the SAME digits-only fact test the sentence build applies to a synthetic pair
// (memory/writing-pairs.js:689 `digitKey(neutral) !== digitKey(unit.text)`). A brief that fails is
// dropped as `fact_mismatch`, never stored.
//
// A brief and its original are owner text and live only in the brain -- exactly like a sentence
// pair. Nothing here logs or reports message text, only counts.
//
// This file is deliberately NOT wired into the weekly job, the pack or the eval: those are later work
// packages. It also never requires memory/writing-pairs.js back, so the dependency walk
// sees no new cycle.

const brain = require('../brain');
const aiShingleIndex = require('../lib/ai-shingle-index');
// The ONE surface->register map (lib/exemplar-text.js), the same one the sentence build reads with.
const { registerOfPairSurface } = require('../lib/exemplar-text');
// The ONE surface predicate the writing store reads with (memory/owner-rows.js), so a message unit is
// selected from exactly the rows the sentence build reads for the same surface.
const { pairSurfacePredicate } = require('./owner-rows');
// The ONE `memories` write door and the ONE self-DM resolver, shared with the sentence layer.
const { resolveSelfDmChannel, writeMemoryRow } = require('./voice-rows');
// The sentence layer's own primitives this module REUSES rather than re-deriving: the deterministic
// pair id, the train/held-out split, the digits-only fact key, the reply parser, the per-row owner filter
// (`ownerRowText`) and the production LLM seam. `writing-pairs.js` never requires THIS
// file, so the edge is one-way.
const {
  PAIR_TARGET, MAX_REPLY_TOKENS, pairSourceId, splitOf, digitKey, parseStringArray,
  ownerRowText, defaultComplete,
} = require('./writing-pairs');
// (test-reach ratchet): the pack's whole-message READ path — the content-brief prompt
// and its sha, the flag, the surface normalizer and `selectMessagePairs` — MOVED to
// memory/writing-message-read.js, a cycle-free leaf the pack can reach. Re-exported below, so every
// caller of this module is unchanged. The WRITE/BUILD path (`buildMessagePairs`, `writeMemoryRow`,
// `defaultComplete`) stays here.
const {
  BRIEF_PROMPT, briefPromptSha, messagePairsOn, selectMessagePairs,
  normalizeSurface: normalizeSurfaceRead,
} = require('./writing-message-read');

// The row `unit` value; a sentence pair carries none, so `unit:'message'` is what tells the two
// layers apart in one store.
const MESSAGE_UNIT = 'message';
// The same per-surface target as the sentence build (writing-pairs.js:66 PAIR_TARGET).
const MESSAGE_PAIR_TARGET = PAIR_TARGET;
// Whole messages per LLM call. A whole email is far larger than a sentence, so the batch is 25x
// smaller than the sentence build's 50 -- the reply stays inside MAX_REPLY_TOKENS.
const MESSAGE_BATCH = 5;

// The row scan bound, mirroring the sentence build's own `CANDIDATE_ROW_LIMIT` (writing-pairs.js:89).
// Private there, so it is restated here as the same number.
const MESSAGE_ROW_LIMIT = 5000;

const VOICE_SOURCE = 'memda-writing';
const PAIR_TYPE = 'writing_pair';

// The deterministic row id, reusing `pairSourceId`'s hash with a DISTINCT prefix, so a message
// pair of the same text as a sentence pair can never share (and so collide on) one row.
function messagePairSourceId(register, original) {
  return pairSourceId(register, original).replace(/^writing-pair:/, 'writing-message-pair:');
}

/** The build/read key on a SURFACE; the message-pair spelling of the shared normalizer. */
function normalizeSurface(surface) {
  return normalizeSurfaceRead(surface, 'writing-message-pairs');
}

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // REPORT: no brain on this host -> the caller reports written:0 with a `brain_unavailable` gap,
    // never a throw (the same answer the sentence build gives).
    return null;
  }
}

// --- the unit ------------------------------------------------------------------------------

/**
 * Whole cleaned owner items for one surface: `candidateUnits`' row half (memory/writing-pairs.js
 * `candidateUnits`, the per-row filters) WITHOUT the sentence split. Every filter is the one the
 * sentence build applies, reached through the same exported helpers:
 *
 *   - the surface predicate (`pairSurfacePredicate`, memory/owner-rows.js:141),
 *   - the owner's Slack self-DM skip (`resolveSelfDmChannel`, memory/voice-rows.js:15),
 *   - `classifyAuthorship` owner and not `ai_assisted` (brain/agent-memory-evidence.js:225),
 *   - `cleanExemplarText` (lib/exemplar-text.js:93) and `exemplarQuality(cleaned).ok`
 *     (lib/exemplar-text.js:285).
 *
 * The unit is the WHOLE cleaned message, so paragraphing, openers and closers survive -- unlike a
 * sentence slice, which is what the sentence layer stores.
 *
 * @param {{surface:string, brainDb?:object, limit?:number}} args
 * @returns {Array<{text:string, source_memory_id:string}>}
 */
function messageUnits({ surface, brainDb, limit = MESSAGE_ROW_LIMIT } = {}) {
  const surf = normalizeSurface(surface);
  const db = brainDb || openDb();
  if (!db) return [];

  // The live AI-paste index decides when this process already has one; otherwise the flag a
  // relabel backfill stamped on the row's metadata is honoured (peek never pays the build).
  const pasteIndex = aiShingleIndex.peekAiShingleIndex();
  const selfDmChannel = resolveSelfDmChannel(db);

  let rows;
  try {
    rows = db.prepare(
      `SELECT id, content, source, source_channel, memory_type, direction, metadata, timestamp FROM memories
        WHERE ${pairSurfacePredicate(surf).sql}
        ORDER BY timestamp DESC LIMIT ?`,
    ).all(limit);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no owner rows to sample
    return [];
  }

  const units = [];
  for (const row of rows) {
    // The per-row owner filter is the sentence build's ONE definition
    // (`ownerRowText`, memory/writing-pairs.js) -- self-DM skip, authorship, clean + quality gate.
    const cleaned = ownerRowText(row, { selfDmChannel, aiShingleIndex: pasteIndex });
    if (cleaned === null) continue;
    units.push({ text: cleaned, source_memory_id: row.id });
  }
  return units;
}

// --- the LLM seam --------------------------------------------------------------------------------

// The production `complete` seam is the sentence build's own (`defaultComplete`,
// memory/writing-pairs.js:409, imported at the top): the message build is part of the same weekly
// `writing-pairs-build` job, and no model id is ever named here either.

function seamModel(complete) {
  const model = complete && complete.model;
  return typeof model === 'string' && model ? model : null;
}

/** `[{role:'user', content: BRIEF_PROMPT + '\n\n' + numbered}]` -- the fixed instruction, then items. */
function briefMessages(batch) {
  const numbered = batch.map((unit, index) => `${index + 1}. ${unit.text}`).join('\n');
  return [{ role: 'user', content: `${BRIEF_PROMPT}\n\n${numbered}` }];
}

// --- the build -----------------------------------------------------------------------------

/** The `source_id` of every stored pair row, whatever its layer (the insert door dedupes on it). */
function storedPairSourceIds(db) {
  try {
    return new Set(
      db.prepare(`SELECT source_id FROM memories WHERE source = ? AND memory_type = ?`)
        .all(VOICE_SOURCE, PAIR_TYPE)
        .map((row) => String(row.source_id ?? '')),
    );
  } catch {
    // expected: a brain without the memories table (bootstrap) has no stored pairs
    return new Set();
  }
}

/** The message units this surface has not paired yet, plus how many were dropped for that reason. */
function unpairedMessageUnits(candidates, register, storedIds) {
  const kept = [];
  let alreadyPaired = 0;
  for (const unit of candidates) {
    if (storedIds.has(messagePairSourceId(register, unit.text))) alreadyPaired += 1;
    else kept.push(unit);
  }
  return { kept, alreadyPaired };
}

/**
 * Build up to `target` message pairs for ONE surface: batch whole messages, ask the model for one
 * content brief per message, keep the brief only when it passes the sentence build's own fact check,
 * then store the pair through the ONE `writeMemoryRow` door.
 *
 * Batch, reply-parse and `llm_error` handling mirror memory/writing-pairs.js `buildPairs`: a batch is
 * `MESSAGE_BATCH` units, a thrown call is retried once, an unusable/!length-mismatched reply counts
 * `llm_error` for the batch rather than throwing. A brief whose digits do not match the original
 * (`digitKey`, writing-pairs.js:689) is `fact_mismatch`. Already-paired originals are dropped before
 * any model call (like `unpairedCandidates`), so a rerun pays nothing and writes nothing.
 *
 * `dryRun` makes the same calls but writes nothing; the would-be pairs come back in `pairs` for
 * measurement (the leakage numbers).
 *
 * @param {{surface:string, brainDb?:object, complete?:Function, dryRun?:boolean, target?:number}} args
 * @returns {Promise<{written:number, skipped:{fact_mismatch:number, llm_error:number, duplicate:number},
 *   gap:null|'brain_unavailable'|'no_candidates'|'candidates_exhausted',
 *   dry_run?:true, would_write?:number, pairs?:Array<{original:string, brief:string, source_memory_id:string}>}>}
 */
async function buildMessagePairs({ surface, brainDb, complete, dryRun = false, target = MESSAGE_PAIR_TARGET } = {}) {
  const surf = normalizeSurface(surface);
  const register = registerOfPairSurface(surf);
  const prompt_sha = briefPromptSha();
  const skipped = { fact_mismatch: 0, llm_error: 0, duplicate: 0 };

  const db = brainDb || openDb();
  const goal = Math.floor(Number(target) || 0);
  if (!db) return { written: 0, skipped, gap: 'brain_unavailable' };

  const all = messageUnits({ surface: surf, brainDb: db });
  const { kept: candidates } = unpairedMessageUnits(all, register, storedPairSourceIds(db));
  if (!candidates.length) return { written: 0, skipped, gap: 'no_candidates' };

  const seam = typeof complete === 'function' ? complete : defaultComplete({ brainDb: db });
  const shortfall = Math.min(goal, candidates.length);
  // 2x the shortfall positions: headroom for the refusals a batch may hold, never a full walk.
  const maxBatches = 2 * Math.ceil(shortfall / MESSAGE_BATCH);
  const pairs = []; // the dry run's own output; empty on a real build

  let written = 0;    // rows persisted (membership in the store)
  let wouldWrite = 0; // fact-check-passing briefs -- the run's own progress in both modes
  let batches = 0;
  let consumed = 0;
  while (wouldWrite < shortfall && consumed < candidates.length && batches < maxBatches) {
    const size = Math.min(MESSAGE_BATCH, shortfall - wouldWrite);
    const batch = candidates.slice(consumed, consumed + size);
    consumed += batch.length;
    batches += 1;

    let replies = null;
    for (let attempt = 0; attempt < 2 && replies === null; attempt += 1) {
      try {
        replies = parseStringArray(await seam(briefMessages(batch), { maxTokens: MAX_REPLY_TOKENS }));
      } catch {
        // REPORT: a transport failure is retried; if every attempt throws the whole batch counts
        // `llm_error` (below) instead of turning the call's failure into a throw.
        replies = null;
      }
      if (replies && replies.length !== batch.length) replies = null;
    }
    if (!replies) {
      skipped.llm_error += batch.length;
      continue;
    }

    // Read AFTER the call: the production seam learns the resolved model from completeForRole's own
    // resolution, so only a completed call can name it (null when the seam cannot say).
    const model = seamModel(seam);
    for (let index = 0; index < batch.length; index += 1) {
      const unit = batch[index];
      const brief = String(replies[index] ?? '').trim();
      // The SAME digits-only fact test the sentence build applies to a synthetic pair
      // (memory/writing-pairs.js:689): a brief that drops/alters a number is a `fact_mismatch`.
      if (!brief || brief === unit.text || digitKey(brief) !== digitKey(unit.text)) {
        skipped.fact_mismatch += 1;
        continue;
      }
      wouldWrite += 1;
      if (dryRun) {
        pairs.push({ original: unit.text, brief, source_memory_id: unit.source_memory_id });
        continue;
      }
      const stored = await writeMemoryRow({
        source: VOICE_SOURCE,
        direction: 'outbound',
        memory_type: PAIR_TYPE,
        content: unit.text,
        timestamp: new Date().toISOString(),
        source_id: messagePairSourceId(register, unit.text),
        metadata: JSON.stringify({
          register,
          surface: surf,
          unit: MESSAGE_UNIT,
          neutral: brief,
          origin: 'synthetic',
          source_memory_id: unit.source_memory_id,
          built_with: { model, prompt_sha },
          split: splitOf(unit.text),
          revoked_at: null,
        }),
      });
      if (stored.duplicate) skipped.duplicate += 1;
      else written += 1;
    }
  }

  const gap = wouldWrite < shortfall ? 'candidates_exhausted' : null;
  if (dryRun) return { written: 0, skipped, gap, dry_run: true, would_write: wouldWrite, pairs };
  return { written, skipped, gap };
}

// --- the pack's read path ------------------------------------------------------------------------
//
// `selectMessagePairs` (with its `wordSet`/`wordSetJaccard` ranking helpers and
// `parseMetadata`) MOVED to memory/writing-message-read.js. It is re-exported from here below, so the
// public surface of this module is unchanged.

module.exports = {
  MESSAGE_UNIT,
  MESSAGE_PAIR_TARGET,
  MESSAGE_BATCH,
  MESSAGE_ROW_LIMIT,
  BRIEF_PROMPT,
  briefPromptSha,
  messagePairSourceId,
  messagePairsOn,
  messageUnits,
  briefMessages,
  buildMessagePairs,
  selectMessagePairs,
};
