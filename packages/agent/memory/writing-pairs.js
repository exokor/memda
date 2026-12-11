'use strict';

// The per-user, per-register store of
// neutral -> original pseudo-parallel pairs.
//
// NO HAND-WRITTEN STYLE KNOWLEDGE. Nothing in this file encodes a style rule, a phrase list or a
// detector. The only inputs are (a) the user's own text, read through the ONE exemplar-text primitive
// (`lib/exemplar-text.js`) and the ONE authorship split (`brain/agent-memory-evidence.js`), (b) the
// fixed neutralizing instruction below, and (c) a digits-only fact-preservation check. Style knowledge
// is what the pairing MODEL learns from the pairs, never what this file asserts.
//
// Only user-authored text is voice evidence: a candidate is a live `message_sent`/`email_sent`
// row that `classifyAuthorship` types `owner` and does NOT flag `ai_assisted`, minus the owner's Slack
// self-DM (instruction, not voice).
//
// One `memories` row per pair -- `source='memda-writing'`, `memory_type='writing_pair'`,
// `content=<original>`, `metadata.neutral=<neutral>`. No new table, no migration. The row is
// STORED once (idempotent by `source_id`) so a rerun is a `duplicate`, never a second copy.
//
// Selection is style diversity, not similarity to a request: farthest-point sampling on the
// original's embedding, so the served examples spread across style. The hot path (`selectPairs`) never
// computes an embedding -- it reads the stored `fp_rank`.
//
// Storage idempotence is the brain's own `source = 'memda-writing'` + `source_id` uniqueness: the
// `source_id` is a deterministic hash of `register + '\n' + original`, so the same pair is the same
// row on every machine.

const brain = require('../brain');
// `sha256Hex`/`splitOf` MOVED to memory/writing-message-read.js
// (a cycle-free leaf the pack's whole-message read path can reach). Re-exported below so every caller is
// unchanged. This file keeps no second copy.
const { sha256Hex, splitOf, ownerRowText } = require('./writing-message-read');
const aiShingleIndex = require('../lib/ai-shingle-index');
const {
  PAIR_SURFACES, cleanExemplarText, containsPii, exemplarQuality,
  pairSurfaceOf, pairSurfaceOfFamily, registerOfPairSurface, rowFamily, surfaceFamily, MAX_URL_SHARE,
} = require('../lib/exemplar-text');
const { pairSurfacePredicate, selectRowsById, pairSurfacesOf } = require('./owner-rows');
const envFlags = require('../lib/env-flags');
// The repository's ONE sentence rule (was restated in this file, accepted-finals.js and
// note-dedupe.js) now lives in lib/sentence-split.js.
const { splitSentences } = require('../lib/sentence-split');
// The daily owner-sent freshness
// probe. The read is a leaf module (no brain.js), and the alert write goes through the SAME brainWrite
// seam skill-planner.js uses for the service-alert store.
const { DAY_MS, ownerSentFreshness, reportStaleSources } = require('../lib/source-freshness');
const { brainWrite } = require('../loops/brain-write');
// The document register reads the stored chunk corpus; the paragraph split is the ONE
// `splitParagraphs` the chunker itself uses, so a `voice_paragraphs` index means the same thing in both.
const driveDocs = require('./drive-docs');
// The ONE `memories` write door and the ONE self-DM resolver, both already owned by writing-pack.js
// (the sibling writing-pack.js). Requiring them instead of copying keeps a single source of truth for the
// row shape and for "the owner talking TO an agent is instruction, never voice".
const { writeMemoryRow, resolveSelfDmChannel } = require('./voice-rows');
// The pack's ONE pair order and its two numbers, in a cycle-free module the eval can
// require too (this file used to hold the only copy; `writing-eval.js -> writing-pairs.js ->
// writing-profile.js -> writing-eval.js` is a require cycle, so the eval can never read them here).
const { PACK_K, PAIRS_BUDGET, REAL_EDIT_ORIGINS, orderPairs, withinPairsBudget } = require('./writing-pair-order');

// The fixed neutralizing instruction. It is the ONLY prompt text in this file, and the
// pairs it produces are the only style evidence the store ever holds.
const NEUTRALIZE_PROMPT = 'Rewrite each numbered sentence in a neutral, standard professional register. '
  + 'Keep the meaning and every fact identical; change only wording, word order and sentence structure as a '
  + 'typical writer would. Return ONLY a JSON array of strings, same order, same count.';

const PAIR_TARGET = 200; // plateau ~100; 200 leaves a held-out split
const HELDOUT_SHARE = 0.25; // 50 of 200 reserved for writing-eval
const BATCH = 50; // sentences per LLM call

const VOICE_SOURCE = 'memda-writing';
const PAIR_TYPE = 'writing_pair';
// A pair REGISTER is what the row stores (`message` | `document`); a pair SURFACE is what it is built
// and read as (`chat | email | text | document`, lib/exemplar-text.js PAIR_SURFACES). The build, the
// plan and the count all take a SURFACE; the register is derived (`registerOfPairSurface`).
const REGISTERS = Object.freeze(['message', 'document']);
const MESSAGE_REGISTER = 'message';

// A pair sentence is prose, not a fragment and not a wall of text: 6-40 prose words (the same word
// counter the exemplar primitive uses, so a link-only line cannot pass as a sentence).
const MIN_SENTENCE_WORDS = 6;
const MAX_SENTENCE_WORDS = 40;
// The ONE origin the sentence floor applies to. `recordEditPair` refuses `too_short` for it and
// memory/relabel-backfill.js's `edit_pair_floor` step revokes the stored rows of it, so the guard and
// the cleanup can never drift. A `correction` is a SPAN the owner quoted, not a whole sentence,
// so it is exempt at both sites.
const EDIT_FLOOR_ORIGIN = 'edit';
// The row scan bound. One owner row per `LIMIT` is enough to fill PAIR_TARGET several times over; the
// scan is the only unbounded read in the build, so it is bounded here rather than by the caller.
const CANDIDATE_ROW_LIMIT = 5000;
// `selectPairs` reads train-split rows only; 2x the pair target leaves headroom for the edit/correction
// origins the edit/correction path adds without the hot path ever reading the whole table.
const SELECT_ROW_LIMIT = 2000;
// One batch is <= BATCH sentences of <= MAX_SENTENCE_WORDS words each (~3k tokens), so 4096 tokens is
// the honest ceiling for the JSON array reply.
const MAX_REPLY_TOKENS = 4096;

// The sentence splitter is a SPLIT, not a style judgement: the shared rule in lib/sentence-split.js
// (`/(?<=[.!?])\s+|\n+/`), which this file now requires instead of restating.
// Digits are the whole fact-preservation contract: the sorted sequence of digit runs must match
// exactly. Nothing else about the two sentences is compared.
const DIGIT_RUN_RE = /\d+/g;

// The prompt identity stored on every row, so a prompt change retires every pair and rebuilds.
function promptSha() {
  return sha256Hex(NEUTRALIZE_PROMPT).slice(0, 16);
}

// The one flag that turns the build on, read the same way writing-pack.js reads
// MEMDA_VOICE_EXEMPLAR_FILTERS -- through the shared env-flags parser, default ON.
function writingPairsEnabled() {
  return envFlags.boolFlag('MEMDA_WRITING_PAIRS', true);
}

function normalizeRegister(register) {
  const value = String(register ?? '').trim().toLowerCase();
  if (!REGISTERS.includes(value)) {
    throw new TypeError(`writing-pairs: register must be one of ${REGISTERS.join('|')} (got ${JSON.stringify(register)})`);
  }
  return value;
}

/** The build/plan/count all key on a SURFACE; anything else is a caller bug, never a guess. */
function normalizeSurface(surface) {
  const value = String(surface ?? '').trim().toLowerCase();
  if (!PAIR_SURFACES.includes(value)) {
    throw new TypeError(`writing-pairs: surface must be one of ${PAIR_SURFACES.join('|')} (got ${JSON.stringify(surface)})`);
  }
  return value;
}

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // REPORT: no brain on this host -> the caller reports written:0 with a `brain_unavailable` gap,
    // never a throw (the scheduler's own error path is for real failures).
    return null;
  }
}

function parseMetadata(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a legacy/unparsable metadata blob is not a pair row; the row is skipped, never guessed
    return null;
  }
}

/** Deterministic id for one pair: the same (register, original) is the same row everywhere. */
function pairSourceId(register, original) {
  return `writing-pair:${sha256Hex(`${register}\n${original}`)}`;
}

/** The sorted sequence of digit runs -- the ONE fact the pair check compares. */
function digitKey(text) {
  const runs = String(text ?? '').match(DIGIT_RUN_RE);
  return runs ? runs.slice().sort().join('|') : '';
}

// `splitSentences` is imported from lib/sentence-split.js at the top of this file.

// --- candidate sampling -------------------------------------------------------------------

// `ownerRowText` (the per-row owner filter) lives in memory/writing-message-read.js, the
// cycle-free leaf the structure profile also reads through; imported at the top and re-exported below.

/**
 * The owner-authored sentences this SURFACE can build from, newest first.
 *
 * Every non-document surface reads its own rows (`pairSurfacePredicate` — the same predicate the
 * writing store's read uses, so chat/email/text can never drift apart), keeps the ones
 * `classifyAuthorship` types `owner` and does not flag `ai_assisted`, skips the owner's Slack self-DM
 * channel, cleans and quality-gates the text through `lib/exemplar-text.js`, then splits it into 6-40
 * word sentences. The `document` surface reads the paragraph verdicts (see `documentUnits`).
 *
 * The SELECT is scoped to the surface, so `limit` bounds THAT surface's rows. Before, the one
 * mixed read took the newest `limit` rows across every surface together, so the surface with the most
 * rows crowded the others out and a quieter surface was left with few candidates.
 *
 * @param {{surface:string, brainDb?:object, limit?:number, aiShingleIndex?:object}} args
 * @returns {Array<{text:string, source_memory_id:string}>}
 */
function candidateUnits({ surface, brainDb, limit = CANDIDATE_ROW_LIMIT, aiShingleIndex: index = undefined } = {}) {
  const surf = normalizeSurface(surface);
  const db = brainDb || openDb();
  if (!db) return [];
  if (surf === 'document') return documentUnits({ db, limit });

  // The live AI-paste index decides when this process already has one; otherwise the flag a
  // relabel backfill stamped on the row's metadata is honoured (peek never pays the ~2.7 s build).
  const pasteIndex = index === undefined ? aiShingleIndex.peekAiShingleIndex() : index;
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
  const seen = new Set();
  for (const row of rows) {
    // The per-row owner filter is ONE definition (`ownerRowText`), shared with the whole-message layer.
    const cleaned = ownerRowText(row, { selfDmChannel, aiShingleIndex: pasteIndex });
    if (cleaned === null) continue;

    for (const sentence of splitSentences(cleaned)) {
      const quality = exemplarQuality(sentence);
      if (quality.prose_words < MIN_SENTENCE_WORDS || quality.prose_words > MAX_SENTENCE_WORDS) continue;
      if (quality.url_share > MAX_URL_SHARE) continue; // mostly a URL, not prose
      if (containsPii(sentence)) continue; // a contact detail teaches no style and must never be served
      if (seen.has(sentence)) continue;
      seen.add(sentence);
      units.push({ text: sentence, source_memory_id: row.id });
    }
  }
  return units;
}

/**
 * The document-register candidates: the sentences of the paragraphs marked as the
 * owner's voice. Only a `solo` chunk row with a `voice_paragraphs` array contributes; each listed
 * paragraph index is split into sentences and gated exactly like the message branch (same 6-40 prose
 * word window, same URL ceiling, same near-duplicate skip). `source_memory_id` is the chunk row id.
 *
 * @param {{db:object, limit:number}} args
 * @returns {Array<{text:string, source_memory_id:string}>}
 */
function documentUnits({ db, limit }) {
  let rows;
  try {
    rows = db.prepare(
      `SELECT id, content, metadata FROM memories
        WHERE source = ? AND memory_type = ?
        ORDER BY timestamp DESC LIMIT ?`,
    ).all(driveDocs.DOC_MEMORY_SOURCE, driveDocs.DOC_MEMORY_TYPE, limit);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no document corpus
    return [];
  }

  const units = [];
  const seen = new Set();
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (!meta || meta.authorship !== 'solo') continue; // multi/unknown docs are recall only
    if (!Array.isArray(meta.voice_paragraphs) || meta.voice_paragraphs.length === 0) continue;
    const paragraphs = driveDocs.splitParagraphs(String(row.content ?? ''));
    for (const paragraphIndex of meta.voice_paragraphs) {
      if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0 || paragraphIndex >= paragraphs.length) continue;
      const cleaned = cleanExemplarText(paragraphs[paragraphIndex]);
      for (const sentence of splitSentences(cleaned)) {
        const quality = exemplarQuality(sentence);
        if (quality.prose_words < MIN_SENTENCE_WORDS || quality.prose_words > MAX_SENTENCE_WORDS) continue;
        if (quality.url_share > MAX_URL_SHARE) continue; // mostly a URL, not prose
        if (containsPii(sentence)) continue; // same rule as the message branch
        if (seen.has(sentence)) continue;
        seen.add(sentence);
        units.push({ text: sentence, source_memory_id: row.id });
      }
    }
  }
  return units;
}

// --- diversity selection -------------------------------------------------------------------

function squaredDistance(a, b) {
  let total = 0;
  for (let i = 0; i < a.length; i += 1) {
    const delta = a[i] - b[i];
    total += delta * delta;
  }
  return total;
}

/**
 * farthest-point order. Start from the candidate nearest the centroid, then repeatedly take the
 * candidate with the largest minimum distance to the chosen set. Deterministic for fixed vectors.
 *
 * @param {number[][]} vectors
 * @param {number} [limit] stop after this many points (the caller only stores that many)
 * @returns {number[]} indexes into `vectors`
 */
function farthestPointOrder(vectors, limit = vectors.length) {
  const n = vectors.length;
  if (!n) return [];
  const want = Math.max(0, Math.min(Math.floor(limit) || 0, n));
  if (!want) return [];

  const dim = vectors[0].length;
  const centroid = new Array(dim).fill(0);
  for (const vector of vectors) {
    for (let d = 0; d < dim; d += 1) centroid[d] += vector[d] / n;
  }
  let start = 0;
  let best = Infinity;
  for (let i = 0; i < n; i += 1) {
    const distance = squaredDistance(vectors[i], centroid);
    if (distance < best) { best = distance; start = i; }
  }

  const chosen = [start];
  const taken = new Uint8Array(n);
  taken[start] = 1;
  const minDistance = new Float64Array(n);
  for (let i = 0; i < n; i += 1) minDistance[i] = squaredDistance(vectors[i], vectors[start]);

  while (chosen.length < want) {
    let next = -1;
    let nextBest = -1;
    for (let i = 0; i < n; i += 1) {
      if (taken[i]) continue;
      if (minDistance[i] > nextBest) { nextBest = minDistance[i]; next = i; }
    }
    if (next < 0) break;
    taken[next] = 1;
    chosen.push(next);
    for (let i = 0; i < n; i += 1) {
      if (taken[i]) continue;
      const distance = squaredDistance(vectors[i], vectors[next]);
      if (distance < minDistance[i]) minDistance[i] = distance;
    }
  }
  return chosen;
}

/** mulberry32: the seeded PRNG the fallback shuffle uses (deterministic, dependency-free). */
function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededOrder(n, seed) {
  const random = mulberry32(seed);
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const swap = order[i];
    order[i] = order[j];
    order[j] = swap;
  }
  return order;
}

/** The fallback seed: fixed for a (register, prompt) pair, so a rerun picks the same sample. */
function fallbackSeed(register) {
  return parseInt(sha256Hex(`${register}\n${promptSha()}`).slice(0, 8), 16);
}

/**
 * Production `embed`: `packages/agent/embeddings.js batchComputeEmbeddings` with the active provider. A
 * missing provider returns null (the module degrades, it does not throw), which the caller reads as
 * "unavailable" and answers with the seeded-random fallback.
 */
async function defaultEmbed(texts) {
  const embeddings = require('../embeddings'); // a literal specifier: the static walk follows it
  return embeddings.batchComputeEmbeddings(texts);
}

async function embedAll(texts, embed) {
  const seam = typeof embed === 'function' ? embed : defaultEmbed;
  try {
    const vectors = await seam(texts);
    if (Array.isArray(vectors) && vectors.length === texts.length && vectors.every((v) => Array.isArray(v) && v.length)) {
      return vectors;
    }
    return null;
  } catch {
    // REPORT: an embedder that is down is not a build failure -- the caller falls back to the
    // seeded random sample and says so via `diversity:'seeded_random'`.
    return null;
  }
}

// --- the LLM seam --------------------------------------------------------------------------------

/**
 * Production `complete`: `completeForRole` for the registered `writing-pairs-build` task (already
 * mapped to the `background` role in llm/model-roles.js -- no model id is ever named here, per
 * tools/lint-model-roles.js). The resolved model is recorded on the seam so `buildPairs` can store
 * it in `built_with.model` without a second resolution.
 */
function defaultComplete({ brainDb }) {
  const seam = async (messages, { maxTokens } = {}) => {
    const { completeForRole } = require('../llm/model-roles');
    const result = await completeForRole({
      // The role resolver reads a brain MODULE (getModelDefault/…), never this file's raw
      // sqlite handle — `brainDb` stays the data handle for the file's own SQL.
      brain,
      task: 'writing-pairs-build',
      messages,
      maxTokens,
    });
    seam.model = typeof result?.model === 'string' && result.model ? result.model : null;
    return result?.content || '';
  };
  seam.model = null;
  return seam;
}

function seamModel(complete) {
  const model = complete && complete.model;
  return typeof model === 'string' && model ? model : null;
}

/** `[{role:'user', content: NEUTRALIZE_PROMPT + '\n\n' + numbered}]` -- verbatim. */
function neutralizeMessages(batch) {
  const numbered = batch.map((unit, index) => `${index + 1}. ${unit.text}`).join('\n');
  return [{ role: 'user', content: `${NEUTRALIZE_PROMPT}\n\n${numbered}` }];
}

/** The reply as a string array, or null when it is not one (fences tolerated, nothing else guessed). */
function parseStringArray(reply) {
  const text = String(reply ?? '').trim();
  if (!text) return null;
  const attempts = [text];
  const open = text.indexOf('[');
  const close = text.lastIndexOf(']');
  if (open !== -1 && close > open) attempts.push(text.slice(open, close + 1));
  for (const attempt of attempts) {
    let parsed;
    try {
      parsed = JSON.parse(attempt);
    } catch {
      continue; // expected: not JSON on this attempt; the next (bracket-sliced) form may be
    }
    if (!Array.isArray(parsed)) continue;
    if (!parsed.every((item) => typeof item === 'string')) continue;
    return parsed.map((item) => item.trim());
  }
  return null;
}

// --- the build -----------------------------------------------------------------------------

/**
 * The live pairs of the whole store, grouped by the ONE surface resolver
 * (`memory/owner-rows.js pairSurfacesOf`), for this prompt. `unresolved` is a pair whose source row is
 * gone and which recorded no surface.
 *
 * @param {object} db a brain handle
 * @param {string} prompt the prompt identity the row must carry
 * @returns {{chat:number, email:number, text:number, document:number, unresolved:number}}
 */
function livePairCounts(db, prompt = promptSha()) {
  const counts = { chat: 0, email: 0, text: 0, document: 0, unresolved: 0 };
  if (!db || typeof db.prepare !== 'function') return counts;
  let rows;
  try {
    rows = db.prepare(
      `SELECT id, metadata FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.built_with.prompt_sha') = ?
          AND json_extract(metadata, '$.revoked_at') IS NULL`,
    ).all(VOICE_SOURCE, PAIR_TYPE, prompt);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no live pairs
    return counts;
  }

  // The ONE resolver decides which pairs need their source row read (owner-rows.js pairSurfacesOf).
  const entries = [];
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (meta) entries.push({ meta });
  }

  const surfaces = pairSurfacesOf(db, entries.map((entry) => entry.meta));
  for (let index = 0; index < entries.length; index += 1) {
    const surface = surfaces[index];
    if (surface) counts[surface] += 1;
    else counts.unresolved += 1;
  }
  return counts;
}

/** Live pairs of ONE surface: revoked rows are retired, a prompt change rebuilds all. */
function countLivePairs(db, surface, prompt = promptSha()) {
  const counts = livePairCounts(db, prompt);
  const value = counts[surface];
  return Number.isFinite(value) ? value : 0;
}

/**
 * The per-surface pair target the weekly build should aim at, read from the `writing-rules:last_run`
 * record. The eval scores the HELD-OUT split, which is `HELDOUT_SHARE` of the pairs, so a surface whose
 * eval says it needs `n_required` held-out items must build `ceil(n_required / HELDOUT_SHARE)` pairs —
 * never below `PAIR_TARGET`, and still bounded by the available units (the build's own `gap`). The
 * surface's need is the largest finite `n_required` across BOTH deltas. Pure: no I/O, no mutation.
 *
 * @param {string} surface
 * @param {object|null} lastRun the `writing-rules:last_run` record, or null
 * @returns {{target:number, basis:'default'|'eval_need', n_required:number|null}}
 */
function buildTargetFor(surface, lastRun) {
  const fallback = { target: PAIR_TARGET, basis: 'default', n_required: null };
  const surfaceRecord = lastRun && lastRun.surfaces ? lastRun.surfaces[surface] : null;
  const evalRecord = surfaceRecord && typeof surfaceRecord === 'object' ? surfaceRecord.eval : null;
  if (!evalRecord || typeof evalRecord !== 'object') return fallback;
  const needed = [];
  for (const key of ['pairs_vs_neutral', 'rules_vs_pairs']) {
    const delta = evalRecord[key];
    const value = delta && typeof delta === 'object' ? delta.n_required : NaN; // a null need is unknown, never 0
    if (typeof value === 'number' && Number.isFinite(value)) needed.push(value);
  }
  if (!needed.length) return fallback;
  const n_required = Math.max(...needed);
  const target = Math.max(PAIR_TARGET, Math.ceil(n_required / HELDOUT_SHARE));
  return { target, basis: target > PAIR_TARGET ? 'eval_need' : 'default', n_required };
}

/** The build's own empty result, so every early return carries the same keys. */
function emptyBuildResult(surface, register, gap = null, target = PAIR_TARGET) {
  return {
    written: 0,
    skipped: { fact_mismatch: 0, duplicate: 0, llm_error: 0 },
    already_paired: 0,
    batches: 0,
    surface,
    register,
    diversity: null,
    gap,
    target,
  };
}

/** The `source_id` of every stored pair row, whatever its prompt or revocation (the insert door dedupes). */
function storedPairSourceIds(db) {
  try {
    return new Set(
      db.prepare(`SELECT source_id FROM memories WHERE source = ? AND memory_type = ?`)
        .all(VOICE_SOURCE, PAIR_TYPE)
        .map((row) => String(row.source_id ?? '')),
    );
  } catch {
    return new Set(); // expected: a brain without the memories table (bootstrap) has no stored pairs
  }
}

/** The candidates this surface has not paired yet, and how many were dropped for that reason. */
function unpairedCandidates(candidates, register, storedIds) {
  const kept = [];
  let alreadyPaired = 0;
  for (const unit of candidates) {
    if (storedIds.has(pairSourceId(register, unit.text))) alreadyPaired += 1;
    else kept.push(unit);
  }
  return { kept, alreadyPaired };
}

/**
 * What a build would do, without an LLM call and without a write: the existing live count, the
 * shortfall to `target`, and the candidates that do not already carry a pair row.
 */
function planBuild({ surface, target = PAIR_TARGET, brainDb } = {}) {
  const surf = normalizeSurface(surface);
  const register = registerOfPairSurface(surf);
  const prompt = promptSha();
  const db = brainDb || openDb();
  if (!db) {
    return { surface: surf, register, prompt_sha: prompt, existing: 0, shortfall: 0, candidates: [], already_paired: 0, gap: 'brain_unavailable' };
  }
  const existing = countLivePairs(db, surf, prompt);
  const shortfall = Math.max(0, Math.floor(Number(target) || 0) - existing);
  const all = shortfall === 0 ? [] : candidateUnits({ surface: surf, brainDb: db });
  const { kept, alreadyPaired } = unpairedCandidates(all, register, storedPairSourceIds(db));
  // The document corpus exists only once owned-doc paragraphs have been classified.
  const gap = surf === 'document' && shortfall > 0 && !kept.length ? 'no_document_corpus' : null;
  return { surface: surf, register, prompt_sha: prompt, existing, shortfall, candidates: kept, already_paired: alreadyPaired, gap };
}

/**
 * Sample, neutralize, fact-check and store the shortfall to `target` for ONE surface.
 *
 * The run makes progress on a rerun. Candidates that already carry a pair row are dropped
 * BEFORE any ordering (so no model call is paid for a pair the store already holds), and the walk is
 * topped up across batches until `written === shortfall`, the candidate order is exhausted, or the
 * batch bound (`2 * ceil(shortfall / BATCH)`) stops it. A batch is `min(BATCH, shortfall - written)`,
 * so a run never writes more than the shortfall.
 *
 * @param {{surface:string, target?:number, complete?:Function, embed?:Function, brainDb?:object}} args
 * @returns {Promise<{written:number, skipped:{fact_mismatch:number, duplicate:number, llm_error:number},
 *                    already_paired:number, batches:number, surface:string, register:string,
 *                    diversity:string|null, target:number,
 *                    gap:null|'brain_unavailable'|'no_candidates'|'no_document_corpus'|'batch_cap'|'candidates_exhausted'|'llm_unavailable'}>}
 *   `gap:'llm_unavailable'` means every batch failed and nothing was written.
 */
async function buildPairs({ surface, target = PAIR_TARGET, complete, embed, brainDb } = {}) {
  const surf = normalizeSurface(surface);
  const register = registerOfPairSurface(surf);
  const prompt = promptSha();

  const db = brainDb || openDb();
  const goal = Math.floor(Number(target) || 0);
  if (!db) return emptyBuildResult(surf, register, 'brain_unavailable', goal);

  const existing = countLivePairs(db, surf, prompt);
  const shortfall = Math.max(0, goal - existing);
  if (shortfall === 0) return emptyBuildResult(surf, register, null, goal);

  const all = candidateUnits({ surface: surf, brainDb: db });
  const { kept: candidates, alreadyPaired } = unpairedCandidates(all, register, storedPairSourceIds(db));
  if (!candidates.length) {
    // The document surface has no corpus until paragraphs are classified, while
    // the message-type surfaces keep their own `no_candidates` label.
    const gap = surf === 'document' ? 'no_document_corpus' : 'no_candidates';
    return { ...emptyBuildResult(surf, register, gap, goal), already_paired: alreadyPaired };
  }

  // 2x the shortfall positions: enough headroom for the refusals a batch may hold, never a full walk.
  const positions = Math.min(candidates.length, 2 * shortfall);
  const vectors = await embedAll(candidates.map((unit) => unit.text), embed);
  const order = vectors
    ? farthestPointOrder(vectors, positions)
    : seededOrder(candidates.length, fallbackSeed(register)).slice(0, positions);
  const diversity = vectors ? 'farthest_point' : 'seeded_random';

  const seam = typeof complete === 'function' ? complete : defaultComplete({ brainDb: db });
  const prompt_sha = prompt;
  const maxBatches = 2 * Math.ceil(shortfall / BATCH);
  const skipped = { fact_mismatch: 0, duplicate: 0, llm_error: 0 };

  let written = 0;
  let batches = 0;
  let consumed = 0;
  // Batches whose every call THREW — the seam itself is unavailable (the model
  // refusing every call). A call that answers with an unusable reply is counted llm_error too,
  // but it is a prompt/format fault, not an unavailable model, so it never sets the gap below.
  let errorBatches = 0;
  while (written < shortfall && consumed < order.length && batches < maxBatches) {
    const size = Math.min(BATCH, shortfall - written);
    const batch = order.slice(consumed, consumed + size).map((index) => candidates[index]);
    consumed += batch.length;
    batches += 1;

    let replies = null;
    let modelUnavailable = true; // false as soon as any attempt returns without throwing
    for (let attempt = 0; attempt < 2 && replies === null; attempt += 1) {
      try {
        const answer = parseStringArray(await seam(neutralizeMessages(batch), { maxTokens: MAX_REPLY_TOKENS }));
        // The call answered, so the model layer is up. An unusable answer is counted llm_error below
        // but keeps today's batch_cap / candidates_exhausted gap.
        modelUnavailable = false;
        replies = answer;
      } catch {
        // REPORT: a transport failure is retried once below; if every attempt throws, the whole batch
        // counts as llm_error rather than writing a pair nothing produced.
        replies = null;
      }
      if (replies && replies.length !== batch.length) replies = null;
    }
    if (!replies) {
      skipped.llm_error += batch.length;
      if (modelUnavailable) errorBatches += 1;
      continue;
    }
    // Read AFTER the call: the production seam learns the resolved model from completeForRole's own
    // resolution, so only a completed call can name it (null when the seam cannot say).
    const model = seamModel(seam);
    for (let index = 0; index < batch.length; index += 1) {
      const unit = batch[index];
      const neutral = String(replies[index] ?? '').trim();
      if (!neutral || neutral === unit.text || digitKey(neutral) !== digitKey(unit.text)) {
        skipped.fact_mismatch += 1;
        continue;
      }
      const stored = await writeMemoryRow({
        source: VOICE_SOURCE,
        direction: 'outbound',
        memory_type: PAIR_TYPE,
        content: unit.text,
        timestamp: new Date().toISOString(),
        source_id: pairSourceId(register, unit.text),
        metadata: JSON.stringify({
          surface: surf,
          register,
          neutral,
          origin: 'synthetic',
          source_memory_id: unit.source_memory_id,
          built_with: { model, prompt_sha },
          split: splitOf(unit.text),
          fp_rank: existing + (consumed - batch.length + index),
          revoked_at: null,
        }),
      });
      if (stored.duplicate) skipped.duplicate += 1;
      else written += 1;
    }
  }

  // The batch bound is checked first: it is the run's own ceiling, and a refusal-heavy surface hits
  // both limits at once.
  let gap = null;
  if (written < shortfall) gap = batches >= maxBatches ? 'batch_cap' : 'candidates_exhausted';
  // A build that wrote NOTHING because EVERY batch it tried failed with a throw
  // (a refused/absent model, a transport failure) is not a quiet gap — it names the model layer as
  // unavailable. This takes precedence over batch_cap / candidates_exhausted and is what the weekly
  // job turns into a failure (see writingPairsJobDescriptor). A partial failure that wrote at least one
  // pair is never this, and neither is a build whose calls all answered with unusable replies: both
  // keep today's gap. Shortfall > 0 and candidates.length > 0 hold by the early returns above, and
  // every batch that threw wrote nothing, so `errorBatches === batches` implies `written === 0`.
  if (written === 0 && batches > 0 && errorBatches === batches) gap = 'llm_unavailable';
  return { written, skipped, already_paired: alreadyPaired, batches, surface: surf, register, diversity, gap, target: goal };
}

// --- real edit pairs ----------------------------------------------------------------

// A real edit outranks a synthetic pair (`writing-pair-order.js` `REAL_EDIT_ORIGINS`, the one
// definition; imported above). A real edit pair is one sentence-scale correction, never a whole
// document: both sides are refused past this ceiling so a runaway draft cannot land in the store as
// one giant row.
const EDIT_PAIR_MAX_CHARS = 1500;
const WHITESPACE_RUN_RE = /\s+/g;

/** The comparison form of one side: runs of whitespace collapse, so "a  b" and "a\nb" are one text. */
function normalizeWhitespace(text) {
  return String(text ?? '').replace(WHITESPACE_RUN_RE, ' ').trim();
}

// The duplicate id, looked up on the caller's handle when the write door (the brain singleton) could
// not name the existing row itself.
function existingPairId(brainDb, sourceId) {
  if (!brainDb || typeof brainDb.prepare !== 'function') return null;
  try {
    const row = brainDb.prepare('SELECT id FROM memories WHERE source = ? AND source_id = ?')
      .get(VOICE_SOURCE, sourceId);
    return row ? row.id : null;
  } catch {
    return null; // expected: a brain without the memories table (bootstrap) has no row to name
  }
}

/**
 * Record ONE real pair the user's own behaviour produced — `before` is the draft the
 * agent wrote, `after` is what the owner actually sent (`origin:'edit'`) or the replacement span the
 * owner quoted in a correction (`origin:'correction'`).
 *
 * The row goes through the SAME `writeMemoryRow` door `buildPairs` uses, so it carries the shape
 * `selectPairs` reads: `content = after`, `metadata.neutral = before`, the current `prompt_sha` (or
 * the pack's prompt-sha filter would drop it) and a deterministic `source_id` — a rerun is therefore
 * a `duplicate`, never a second copy.
 *
 * There is deliberately NO digit/fact check (unlike synthetic pairs): the owner may be correcting a
 * fact, and that correction is exactly what the pairing model must learn.
 *
 * A real EDIT pair (`origin:'edit'`) is also SENTENCE scale — an `after`
 * below `MIN_SENTENCE_WORDS` prose words is a fragment, not an edit, and is refused `too_short`. A
 * fragment is worse than useless here: REAL_EDIT_ORIGINS are served FIRST (`writing-pair-order.js`),
 * so every stored fragment crowds out a whole-sentence pair. The count is the SAME one the sentence
 * units and the 6-40 window use (`exemplarQuality(test).prose_words`, lib/exemplar-text.js:285 /
 * this file :227), so "6 words" means one thing across the store. Existing fragments are revoked,
 * never deleted (the `edit_pair_floor` step in memory/relabel-backfill.js).
 *
 * A CORRECTION (`origin:'correction'`) is deliberately EXEMPT from the floor: its `after` is the
 * replacement SPAN the owner quoted while rejecting a draft, so a short one is the owner's own
 * wording rather than a truncated fragment — a stored correction of this kind is `origin:'edit'`.
 * Refusing short corrections would throw away exactly the signal this rule exists to
 * keep (see the no-digit-check note above), so a correction is stored whatever its length.
 *
 * @param {{register:string, before:string, after:string, origin:string, ref?:string|null,
 *   brainDb?:object|null, timestamp?:string|null}} args
 * @returns {{ok:boolean, id?:string|null, duplicate?:boolean, code?:string}} `code` is one of
 *   `bad_origin` | `empty_side` | `no_change` | `too_long` | `too_short` (the last only for
 *   `origin:'edit'`) when `ok` is false.
 */
async function recordEditPair({ register, before, after, origin, ref = null, brainDb = null, timestamp = null } = {}) {
  const reg = normalizeRegister(register);
  if (!REAL_EDIT_ORIGINS.includes(origin)) {
    return { ok: false, code: 'bad_origin' };
  }
  const beforeText = String(before ?? '');
  const afterText = String(after ?? '');
  const beforeNorm = normalizeWhitespace(beforeText);
  const afterNorm = normalizeWhitespace(afterText);
  if (!beforeNorm || !afterNorm) return { ok: false, code: 'empty_side' };
  if (beforeNorm === afterNorm) return { ok: false, code: 'no_change' };
  if (beforeText.length > EDIT_PAIR_MAX_CHARS || afterText.length > EDIT_PAIR_MAX_CHARS) {
    return { ok: false, code: 'too_long' };
  }
  // EDIT ONLY (review verdict): the floor is checked AFTER the two length refusals, so a side
  // that is both over-long and short still reports the louder `too_long` (the precedence
  // tests/writing-pairs.test.js pins), and a `correction` span is never refused for its length.
  if (origin === 'edit' && exemplarQuality(afterNorm).prose_words < MIN_SENTENCE_WORDS) {
    return { ok: false, code: 'too_short' };
  }

  const sourceId = pairSourceId(reg, afterText);
  const stored = await writeMemoryRow({
    source: VOICE_SOURCE,
    direction: 'outbound',
    memory_type: PAIR_TYPE,
    content: afterText,
    timestamp: typeof timestamp === 'string' && timestamp ? timestamp : new Date().toISOString(),
    source_id: sourceId,
    metadata: JSON.stringify({
      register: reg,
      neutral: beforeText,
      origin,
      ref: ref == null ? null : String(ref),
      built_with: { model: null, prompt_sha: promptSha() },
      split: splitOf(afterText),
      fp_rank: null,
      revoked_at: null,
    }),
  });
  if (!stored.duplicate) return { ok: true, id: stored.id };
  return { ok: true, id: stored.id != null ? stored.id : existingPairId(brainDb, sourceId), duplicate: true };
}

// --- the pack's read path (hot path) --------------------------------------------------------------

/**
 * The `k` pairs the pack serves for this register. Pure SQL + JS -- no embedding, no LLM call,
 * no write -- so it must stay cheap on the request path.
 *
 * Live rows only (`revoked_at` null, current `prompt_sha`), train split only (a held-out row is never
 * served: that is the eval's own set), edit/correction origins first (newest first), then
 * synthetic pairs by ascending `fp_rank` (the stored farthest-point position).
 *
 * Serve-time hygiene, so rows stored before a rule existed obey it too: a pair whose original or
 * neutral carries structured personal data is never served, nor one whose original no longer
 * survives `cleanExemplarText` unchanged (it holds quoted or forwarded text that is not the owner's).
 * Within each origin rank, pairs from the request surface's own channel family come first
 * (`familyTier`): style follows audience, so a Slack request is answered with Slack pairs before
 * text-message or email ones. No `surface` keeps the stored order.
 *
 * Each served pair also carries its own SURFACE (`pairSurfaceOf`: `meta.surface` first, then the
 * source row's channel family), so a caller can tell how many of the k are the request surface's own
 * rather than a neighbouring message surface (the thin-surface gap).
 *
 * @param {{register:string, surface?:string, k?:number, brainDb?:object}} args
 * @returns {Array<{original:string, neutral:string, origin:string, surface:('chat'|'email'|'text'|'document'|null)}>}
 */
function selectPairs({ register, surface = null, k = PACK_K, brainDb } = {}) {
  const reg = normalizeRegister(register);
  const want = Math.max(0, Math.floor(Number(k) || 0));
  if (!want) return [];
  const db = brainDb || openDb();
  if (!db) return [];

  let rows;
  try {
    rows = db.prepare(
      `SELECT id, content, timestamp, metadata FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND (json_extract(metadata, '$.unit') IS NULL OR json_extract(metadata, '$.unit') <> 'message')
          AND json_extract(metadata, '$.built_with.prompt_sha') = ?
          AND json_extract(metadata, '$.split') = 'train'
          AND json_extract(metadata, '$.revoked_at') IS NULL
        LIMIT ?`,
    ).all(VOICE_SOURCE, PAIR_TYPE, reg, promptSha(), SELECT_ROW_LIMIT);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no pairs to serve
    return [];
  }

  const requestFamily = surfaceFamily(surface);
  // The pair's channel family is its source row's: one primary-key read per pair, only when the
  // request has a family to order by (an unaliased PK seek, never a scan of `memories`).
  const sourceRow = requestFamily
    ? db.prepare('SELECT source, memory_type FROM memories WHERE id = ?')
    : null;
  const rowOf = (meta) => {
    if (!sourceRow || typeof meta.source_memory_id !== 'string' || !meta.source_memory_id) return null;
    return sourceRow.get(meta.source_memory_id) || null;
  };
  const live = [];
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (!meta) continue;
    const origin = typeof meta.origin === 'string' && meta.origin ? meta.origin : 'synthetic';
    const original = String(row.content ?? '');
    const neutral = typeof meta.neutral === 'string' ? meta.neutral : '';
    if (containsPii(original) || containsPii(neutral)) continue;
    if (cleanExemplarText(original) !== original.trim()) continue; // quoted/forwarded material
    const src = rowOf(meta); // the pair's source row, read once: its family orders it AND names its surface
    live.push({
      id: String(row.id),
      original,
      neutral,
      origin,
      family: rowFamily(src || {}),
      surface: pairSurfaceOf(meta, src),
      fp_rank: meta.fp_rank,
      timestamp: String(row.timestamp ?? ''),
    });
  }

  // The ONE order (writing-pair-order.js `orderPairs`) — the eval calls the same one.
  return orderPairs(live, surface).slice(0, want).map((pair) => ({
    original: pair.original,
    neutral: pair.neutral,
    origin: pair.origin,
    surface: pair.surface,
  }));
}

// The next step a `no_pairs` gap names. (The pairs' own character cap `PAIRS_BUDGET` moved
// to writing-pair-order.js, the one definition the eval shares; it is imported and re-exported here.)
const PAIRS_BUILD_NEXT = 'run packages/agent/bin/writing-pairs-build.js';

/**
 * The pairs the pack serves for this request's register, plus the coverage gap that
 * explains a thin answer. Read-only and cheap: `selectPairs` is pure SQL + JS over the stored rows.
 *
 * A `document` request with fewer than `PACK_K` document pairs is filled with the user's MESSAGE
 * pairs (the Docs corpus; until then a document register has no pairs of its own) and
 * reports `pairs_thin`; zero pairs in both registers reports `no_pairs`. Pairs are added whole or
 * not at all, up to `PAIRS_BUDGET` characters of their own.
 *
 * The DOCUMENT gaps above are the document surface's, describing that register's fallback. The MESSAGE side
 * gap that used to be left out: a `message` request whose own surface is THIN now says so. When
 * the request names a surface, `have` is the served pairs from THAT surface (`pairSurfaceOf`); the
 * other message surfaces still fill the pack, and the detail says whether they did. A request with no
 * surface counts every served message pair. Either way, fewer than `PACK_K` reports `pairs_thin` —
 * while a register with no message pairs at all keeps the earlier answer (no gap), so nothing is
 * announced about an empty store.
 */
function selectPackPairs(db, register, surface = null) {
  if (!db) return { pairs: [], gap: null };
  // The request surface orders each register's pairs by channel family (writing-pairs selectPairs);
  // a document's message filler therefore prefers email, then Slack, prose.
  const own = selectPairs({ register, surface, k: PACK_K, brainDb: db });
  const filler = register === 'document' && own.length < PACK_K
    ? selectPairs({ register: 'message', surface, k: PACK_K - own.length, brainDb: db })
    : [];

  let gap = null;
  if (register === 'document' && own.length < PACK_K) {
    gap = own.length + filler.length
      ? {
        code: 'pairs_thin',
        have: own.length,
        want: PACK_K,
        detail: `${own.length} document pairs; filled from message pairs`,
        next: null,
      }
      : { code: 'no_pairs', detail: 'no document or message pairs are stored yet', next: PAIRS_BUILD_NEXT };
  } else if (register === 'message' && own.length > 0) {
    // The request surface's own pairs, resolved once per served pair. A surface the
    // file does not know (no family) falls back to the whole message count, as a no-surface request does.
    const requestSurface = surface ? pairSurfaceOfFamily(surfaceFamily(surface)) : null;
    const have = requestSurface ? own.filter((pair) => pair.surface === requestSurface).length : own.length;
    if (have < PACK_K) {
      const filled = own.length > have; // another message surface padded the pack
      gap = {
        code: 'pairs_thin',
        have,
        want: PACK_K,
        detail: requestSurface
          ? `${have} ${requestSurface} pairs; ${filled ? 'filled from other message surfaces' : 'not filled from other message surfaces'}`
          : `${have} message pairs`,
        next: null,
      };
    }
  }

  // The ONE whole-pair character walk (writing-pair-order.js `withinPairsBudget`).
  // Project to the pack's own three-field shape; `surface` is a selection aid, not pack output.
  const pairs = withinPairsBudget([...own, ...filler])
    .map((pair) => ({ original: pair.original, neutral: pair.neutral, origin: pair.origin }));
  return { pairs, gap };
}

// --- scheduler job ------------------------------------------------------------------------

const WRITING_PAIRS_JOB = 'writing-pairs-build';
// The daily rules job's own record key (memory/writing-rules.js LAST_RUN_KEY). Spelled here as a
// string so this file never requires writing-rules.js; the read goes through claim-harness.
const WRITING_RULES_LAST_RUN_KEY = 'writing-rules:last_run';

/**
 * Train one register scorer per register, right after that register's pair build --
 * no new job, no new schedule. Less than `MIN_TRAIN_PAIRS` live train pairs is the expected answer
 * on a fresh install (`too_few_pairs`), so it is skipped quietly; anything else is reported and
 * never fails the build (the pack simply reports no register score until the next run).
 *
 * @returns {Promise<Array<object>>} one entry per register, for the caller's own logging/telemetry.
 */
async function trainScorers(train, log) {
  const out = [];
  for (const register of REGISTERS) {
    try {
      const result = await train({ register });
      if (result && result.ok) {
        out.push({
          register,
          pairs: result.pairs,
          features: result.features,
          pairwise_acc_cv: result.pairwise_acc_cv,
        });
      } else if (result && result.code !== 'too_few_pairs') {
        out.push({ register, skipped: result.code });
      }
    } catch (err) {
      // REPORT: a scorer failure is a reported gap, never a job failure.
      out.push({ register, error: String(err && err.message ? err.message : err) });
      log.error?.(`[writing-pairs] scorer training failed (${register}):`, err && err.message ? err.message : err);
    }
  }
  return out;
}

/**
 * Part B: the scorer fit (`trainLogistic` + pairwise CV over every pair) is the heavy
 * step the wedge census names, so it must not run on the daemon main thread. `lib/scheduler.js#_runJob`
 * sends a `worker`-declaring descriptor to the worker pool instead of calling `run()` on main, so the flag
 * decides that declaration: ON (default) leaves it to the scheduler's name lookup, OFF pins `worker: false`
 * and restores the earlier inline fit. Scoring works before the first fit: trainScorers tolerates no model.
 */
function scorerTrainingInWorker() {
  return envFlags.boolFlag('MEMDA_WRITING_SCORER_TRAIN_WORKER', true);
}

/**
 * After the scorer step, learn (or refresh) each register's profile -- one new
 * artifact, no new job and no new schedule. The live row is left alone while it is younger than
 * `PROFILE_MAX_AGE_MS`, so a weekly run does not re-bill the propose/verify/eval calls every week.
 *
 * `too_few_pairs` is the expected answer on a store that has not filled up yet and is skipped
 * quietly; anything else is reported and never fails the build -- the pack simply keeps serving
 * whatever profile it already had (or none).
 *
 * @param {{learn:Function, due:Function, log:object}} args injectable seams (the descriptor's deps)
 * @returns {Promise<Array<object>>} one entry per register, for the caller's own logging/telemetry
 */
async function refreshProfiles({ learn, due, log }) {
  const out = [];
  for (const register of REGISTERS) {
    try {
      if (!due({ register })) continue; // a live profile younger than the ceiling is already served
      const result = await learn({ register });
      if (result && result.ok) {
        const statements = Array.isArray(result.statements) ? result.statements.length : 0;
        const gate = result.eval && typeof result.eval.gate === 'string' ? result.eval.gate : null;
        out.push({ register, gate, statements, stored: Boolean(result.stored) });
        if (result.stored) {
          log.log(`[memda] Writing profile learned: ${register} (${statements} statements, gate=${gate})`);
        } else {
          // REPORT: an unstored profile is something the owner may later ask about, so the reason is
          // logged, never only returned to a scheduler that drops it.
          const delta = result.eval && Number.isFinite(result.eval.delta_chrf) ? result.eval.delta_chrf.toFixed(3) : 'n/a';
          log.log(`[memda] Writing profile not stored: ${register} (${statements} statements, gate=${gate}, delta_chrf=${delta})`);
        }
      } else if (result && result.code !== 'too_few_pairs') {
        out.push({ register, skipped: result.code }); // no_statements | llm_error | ...
        log.log(`[memda] Writing profile skipped: ${register} (${result.code})`);
      }
    } catch (err) {
      // REPORT: a profile failure is a reported gap, never a job failure.
      out.push({ register, error: String(err && err.message ? err.message : err) });
      log.error?.(`[writing-pairs] profile learning failed (${register}):`, err && err.message ? err.message : err);
    }
  }
  return out;
}

/**
 * The report when the caller injected no whole-message pass. One loud line plus a typed
 * `{ skipped: 'not_wired' }` — the weekly run must never look as though the layer ran when the caller
 * forgot to wire it (memory/memory-jobs.js wires it on both the registration and the worker path).
 */
function notWiredMessageLayer(log) {
  if (typeof log?.log === 'function') {
    log.log('[memda] Writing message layer: not wired (memory/memory-jobs.js must inject runMessageLayer)');
  }
  return { skipped: 'not_wired' };
}

/**
 * The weekly pair-store build as a scheduler descriptor.
 * Placement is 'home' with the reflect job's shape because the rows are shared `memories` rows; the
 * flag is read BEFORE `runIfHome`, so an off flag claims no home slot and costs nothing
 * at all. Later per-register steps go here, not in agent.js.
 * @param {{ runIfHome: Function, deps?: { writingPairsEnabled?: Function, buildPairs?: Function,
 *   trainScorer?: Function, learnProfile?: Function, profileDue?: Function, readLastRun?: Function,
 *   runMessageLayer?: Function, complete?: Function },
 *   log?: object }} opts
 */
function writingPairsJobDescriptor({ runIfHome, deps = {}, log = console } = {}) {
  const enabled = deps.writingPairsEnabled || writingPairsEnabled;
  const build = deps.buildPairs || buildPairs;
  // The same injectable seam, so a test drives the scorer with a stub and never the embedder.
  const train = deps.trainScorer || ((args) => require('./writing-scorer').trainScorer(args));
  // The same seam once more -- a test drives the profile step with stubs and never a live
  // brain or a real LLM. Both defaults require lazily: writing-profile.js must never require this
  // file back (the dependency walk forbids the cycle).
  const learn = deps.learnProfile || ((args) => require('./writing-profile').learnProfile(args));
  const due = deps.profileDue || ((args) => require('./writing-profile').profileDue(args));
  // The surface target comes from the last recorded eval, read ONCE per run. The read is
  // injectable (tests never touch a real kv) and the default reads the `writing-rules:last_run`
  // checkpoint through claim-harness's own decoder — with this file's own kv shim (`brain.getKv` /
  // `brainWrite`), NOT by requiring writing-rules.js, which would risk a require cycle.
  // The WHOLE-MESSAGE pass for
  // the surfaces whose own data says they are long-form. Its own module, so this file gains no layer
  // logic; INJECTED by the caller (memory/memory-jobs.js — the descriptor registration AND the worker
  // entry both wire it), so this file carries NO require edge into the message layer: one here would
  // close the import cycle lint/test-reach-baseline.json's `largestCycle` refuses and dependency-lint's
  // cycle ceiling (0) forbids.
  const runMessage = typeof deps.runMessageLayer === 'function' ? deps.runMessageLayer : null;
  const readLastRun = deps.readLastRun || (() => {
    const { readCheckpoint } = require('./claim-harness');
    const kv = { getKv: (key) => brain.getKv(key), setKv: (key, value) => brainWrite('setKv', key, value) };
    return readCheckpoint(kv, WRITING_RULES_LAST_RUN_KEY);
  });
  return {
    name: WRITING_PAIRS_JOB,
    placement: 'home', // writes shared `memda-writing` rows from every node's rows otherwise
    networkClass: 'llm',
    // Part B: flag off pins `worker: false`, so lib/scheduler.js runs the fit inline on the
    // main thread (the earlier inline path); ON (default) leaves the field unset (name lookup routes it).
    ...(scorerTrainingInWorker() ? {} : { worker: false }),
    run: () => {
      if (!enabled()) return { skipped: 'flag_off' };
      return runIfHome(WRITING_PAIRS_JOB, async () => {
        let lastRun = null;
        try {
          lastRun = readLastRun();
        } catch {
          lastRun = null; // expected: no readable `writing-rules:last_run` record -> the default target
        }
        // One build per PAIR SURFACE, in PAIR_SURFACES order. The mixed `message` register is
        // gone: a chat, email or text surface is rebuilt from its OWN rows, so the busiest surface can
        // no longer starve the quietest one out of the shared row budget.
        const surfaces = {};
        const failed = []; // { surface, code } for a surface whose build THREW
        const unavailable = [];
        for (const surface of PAIR_SURFACES) {
          const { target, basis } = buildTargetFor(surface, lastRun);
          let built;
          try {
            built = await build({ surface, target });
          } catch (err) {
            // One failed surface never stops the others. Record it and move on -- the rows
            // this surface already wrote stay written (they are rows, not a transaction to roll back),
            // and the next surface still builds. Re-raised as ONE aggregate after the loop.
            // HANDLE: recorded here, re-raised below as the aggregate job failure.
            const code = err.code || err.name || 'Error';
            surfaces[surface] = {
              written: 0,
              error: { code, message: String((err && err.message) || err).slice(0, 200) },
              target,
              target_basis: basis,
            };
            // One result line per surface ALWAYS -- a thrown surface logs its own line
            // too, with `error=<code>` appended.
            log.log(`[memda] Writing pairs build: ${surface} written=0 llm_error=0 gap=none error=${code}`);
            failed.push({ surface, code });
            continue;
          }
          surfaces[surface] = { ...built, target, target_basis: basis };
          // One result line per surface ALWAYS, including `written=0` — the old line
          // logged only when `written > 0`, which is exactly how a build that wrote nothing looked
          // silent for six days.
          log.log(`[memda] Writing pairs build: ${surface} written=${built.written} llm_error=${built.skipped?.llm_error ?? 0} gap=${built.gap ?? 'none'}`);
          if (built.gap === 'llm_unavailable') unavailable.push(surface);
        }
        // A total model failure OR any surface that threw is a JOB failure
        // (the scheduler records an error and backs off), not a silent success — folded into ONE throw
        // that names every failed surface and its cause.
        if (failed.length || unavailable.length) {
          const named = [
            ...failed.map((f) => `${f.surface}(${f.code})`),
            ...unavailable.map((s) => `${s}(llm_unavailable)`),
          ];
          const parts = [];
          if (unavailable.length) parts.push(`model unavailable for ${unavailable.join(',')}`);
          parts.push(`failed surfaces ${named.join(',')}`);
          const err = new Error(`writing-pairs-build: ${parts.join('; ')}`);
          // The shared code is set ONLY when every thrown surface carried the SAME code and no
          // surface returned `llm_unavailable` — then the scheduler's own retryable classification
          // (e.g. SQLITE_WRITE_LOCK_BUSY) applies. Otherwise the code is left unset.
          if (failed.length && !unavailable.length) {
            const codes = new Set(failed.map((f) => f.code));
            if (codes.size === 1) err.code = failed[0].code;
          }
          err.surfaces = surfaces;
          throw err;
        }
        const scorers = await trainScorers(train, log);
        const profiles = await refreshProfiles({ learn, due, log });
        // The message layer runs on the SAME seam as the sentence build above, after the
        // sentence surfaces are banked. It never throws, so it can neither fail this job nor undo a
        // sentence row (memory/writing-message-job.js). When the caller wired no pass the job reports
        // the gap in ONE line and moves on — never a throw, and never a silent absence.
        const message = runMessage
          ? await runMessage({ brainDb: openDb(), complete: deps.complete, log, deps })
          : notWiredMessageLayer(log);
        return { surfaces, scorers, profiles, message };
      });
    },
    intervalMs: 7 * 24 * 60 * 60 * 1000, // weekly
    pool: 'llm_background',
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: 900000, // 15min — off the boot/readiness path and unique in the llm_background pool
    onError: (err) => log.error('[writing-pairs] Error:', err.message),
  };
}

/**
 * The worker-side entry for `writing-pairs-build`. lib/scheduler-worker-jobs.js's
 * `case 'writing-pairs-build'` calls memory/memory-jobs.js::runMemoryWorkerJob, whose
 * `writing-pairs-build` case delegates HERE — the one counted `lib/` → `memory/` seam, so the worker
 * dispatch table gains no new edge on `memda`. Until now the build ran on the daemon MAIN thread,
 * where it could stall the event loop while it ran.
 *
 * The worker has no agent.js closure, so the placement gate is runIfHome — read AFTER the flag,
 * exactly as the descriptor's own `run` does, so an off flag claims no home slot and costs nothing.
 * It is INJECTED by the caller, never required here: a `memory/ → lib/derivation-home.js` require on
 * this path would make derivation-home (which requires brain.js) mutually reachable with the largest
 * import cycle and grow lint/test-reach-baseline.json's `largestCycle` past its ceiling — the caller
 * (lib/scheduler-worker-jobs.js, through memory/memory-jobs.js) already holds it. The
 * build/complete/scorer/profile seams are the descriptor's production defaults, so the main-thread
 * registration (memory/memory-jobs.js spreads this same descriptor in) and this worker path cannot
 * drift.
 *
 * The runtime worker opens the brain READ-ONLY: every pair row crosses to the brain owner through
 * `brainWrite` (memory/voice-rows.js `writeMemoryRow`, and this file's own kv shim), and the
 * `background`-role model call is `llm/model-roles.completeForRole`, which the worker process
 * resolves itself — the same split memory-judge's worker body uses.
 *
 * @param {object} opts
 * @param {Function} opts.runIfHome REQUIRED placement gate, injected by the caller
 *   (lib/scheduler-worker-jobs.js passes lib/derivation-home's own `runIfHome`).
 * @param {object} [opts.log] defaults to console.
 * @param {object} [opts.deps] the descriptor's own test seam (production passes nothing).
 * @returns {Promise<object>|object} the job's own run record, or `{ skipped: 'flag_off' }`
 * @throws {TypeError} when `runIfHome` is not injected
 */
function runWritingPairsWorkerJob({ runIfHome, log = console, deps = {} } = {}) {
  if (typeof runIfHome !== 'function') {
    throw new TypeError('runWritingPairsWorkerJob: runIfHome must be injected by the caller (lib/derivation-home.runIfHome)');
  }
  return writingPairsJobDescriptor({ runIfHome, deps, log }).run();
}

// --- owner-sent freshness ------------------------------------------------------------

const VOICE_FRESHNESS_JOB = 'voice-freshness';
// 20 min: off the boot/readiness path, and staggered against writing-pairs-build's own 15 min delay.
const VOICE_FRESHNESS_START_DELAY_MS = 20 * 60 * 1000;

/**
 * The service-alert kvStore, built exactly like skills/skill-planner.js:111's `_serviceAlertKvStore`:
 * the read is the brain's own `getKv`, the write travels through `brainWrite`, so a process that is
 * not the brain owner answers through the owner client instead of throwing.
 */
function freshnessKvStore() {
  return {
    getKv: (key) => brain.getKv(key),
    setKv: (key, value) => brainWrite('setKv', key, value),
  };
}

/** The stale sources in a freshness reading — the one thing a caller can act on. */
function staleSourceNames(freshness) {
  return (Array.isArray(freshness) ? freshness : [])
    .filter((entry) => entry.state === 'stale')
    .map((entry) => entry.source);
}

/**
 * The daily symptom check. It reads the newest owner-sent row per source —
 * never a job's own success — and raises one service alert per stale source. The motivating failure is
 * exactly the case a success-based check calls healthy: a source's job succeeds while the source
 * writes no owner-sent rows.
 *
 * @param {{runIfHome:Function, log?:object, deps?:object}} opts `deps` is the test seam: it may
 *   override `openDb`/`freshness`/`reportStaleSources`/`kvStore`.
 */
function voiceFreshnessJobDescriptor({ runIfHome, log = console, deps = {} } = {}) {
  const open = deps.openDb || openDb;
  const read = deps.freshness || ownerSentFreshness;
  const report = deps.reportStaleSources || reportStaleSources;
  const kvStore = deps.kvStore || freshnessKvStore;
  // The writing-rules job's OWN last run joins the freshness reading, so a job that
  // stops running is named by the existing alert. It is an entry in the same shape (source,
  // memory_type, newest_at, threshold_ms, age_ms, state), read from the kv record the job writes.
  // The note-maintenance job's last run joins it the same way.
  const jobFresh = deps.jobFreshness || ((kv, nowMs) => [
    ...require('./writing-rules').writingRulesFreshness(kv, { nowMs }),
    ...require('./note-dedupe').noteMaintenanceFreshness(kv, { nowMs }),
  ]);
  return {
    name: VOICE_FRESHNESS_JOB,
    placement: 'home', // the alert row is shared state: one node raises it for the fleet
    networkClass: 'local', // one brain read + one kv write — no model call and no network
    run: () => {
      if (!envFlags.boolFlag('MEMDA_VOICE_FRESHNESS', true)) return { skipped: 'flag_off' };
      return runIfHome(VOICE_FRESHNESS_JOB, async () => {
        const db = open();
        if (!db) {
          // REPORT: no brain on this host -> nothing to measure, and no alert invented for it.
          log.log('[memda] Voice freshness: no brain database on this host');
          return { alerted: [], cleared: [], stale_sources: [] };
        }
        const kv = kvStore();
        const freshness = [...read(db), ...jobFresh(kv, Date.now())];
        for (const entry of freshness) {
          if (entry.state === 'stale') {
            log.log(`[memda] Owner-sent source stale: ${entry.source} (last arrived ${entry.newest_at})`);
          }
        }
        const result = await report(kv, freshness);
        // The SAME daily pass also makes a stopped producer visible as a
        // world-state note. The logic lives in memory/source-freshness-notes.js (a data-derived source
        // set, the learned stale rule plus "older than 3 days", one note per source through the store
        // `memda_fact` uses); this file only calls it, so no new scheduler and no new job.
        try {
          await (deps.runSourceNotes || require('./source-freshness-notes').runSourceFreshnessNotes)({
            db,
            nowMs: Date.now(),
            // The running-facts store is passed HERE, not required by the notes module: this file is
            // already inside the reach ratchet's largest cycle, so the edge is one it already has.
            facts: deps.facts || require('../brain/running-facts'),
            writer: deps.noteWriter,
            producerFor: deps.producerFor,
            log,
          });
        } catch (err) {
          // REPORT: a note-write fault must not lose the freshness alert this job already produced.
          log.error('[voice-freshness] source notes error:', err.message);
        }
        return { ...result, stale_sources: staleSourceNames(freshness) };
      });
    },
    intervalMs: DAY_MS,
    // There is no plain 'background' pool in memda (DEFAULT_LANE_SIZES: foreground/llm/llm_background/
    // ollama/embedding/io/task/maintenance), so this non-LLM probe takes 'io' — the same pool as the
    // other read-and-report jobs — rather than claiming an LLM lane it never uses.
    pool: 'io',
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: VOICE_FRESHNESS_START_DELAY_MS,
    onError: (err) => log.error('[voice-freshness] Error:', err.message),
  };
}

// --- voice feedback -------------------------------------------------------------------

const VOICE_FEEDBACK_JOB = 'voice-feedback';
// 25 min: off the boot/readiness path, and staggered against writing-pairs-build's own 15 min delay
// and voice-freshness' 20 min (all three share the llm_background/home boot window).
const VOICE_FEEDBACK_START_DELAY_MS = 25 * 60 * 1000;

/**
 * The daily learn-from-feedback job. The logic lives in
 * memory/voice-feedback.js; this descriptor is the registration (beside the pair build, in this
 * job list rather than agent.js, which is at its function budget).
 *
 * The pair door (`recordEditPair`) is handed over here, and the accepted-finals scan arrives as
 * `deps.scanAcceptedFinals` from the caller: this file REQUIRES voice-feedback.js, so neither module
 * may require `./accepted-finals` back (dependency-lint `cycleScope`, baseline cycles=0 — see
 * voice-feedback.js' own DEPENDENCY NOTE).
 *
 * Placement is 'host', not
 * 'home'. This job's INPUT is the LOCAL CTM transcript store — every node has its own, and the
 * owner's prose sessions live where the owner drafted — so single-homing it on the derivation home
 * read the wrong machine's store. It has no `requires_connection`, so in practice it runs on every node; the
 * rows it writes are shared `memories` rows, and `source_id` (a hash of the rule text) is what makes
 * two nodes converge on ONE row: the id is DETERMINISTIC (brain/deterministic-id.js), so both writers
 * derive the same primary key and brain/memories.js' `INSERT OR IGNORE` keeps the first. The
 * `(source, source_id)` index (brain/schema.js `idx_memories_source`) is NOT unique — convergence is
 * the id rule plus that INSERT, never a constraint. `runIfHome` is therefore accepted but deliberately
 * NOT used here.
 *
 * @param {{ runIfHome?: Function, log?: object, deps?: {
 *   runVoiceFeedback?: Function, scanAcceptedFinals?: Function } }} opts
 */
function voiceFeedbackJobDescriptor({ log = console, deps = {} } = {}) {
  const run = deps.runVoiceFeedback
    || ((args) => require('./voice-feedback').runVoiceFeedbackJob(args)); // lazy: no cycle at load
  return {
    name: VOICE_FEEDBACK_JOB,
    placement: 'host', // The local CTM store is the input, and every node has one
    networkClass: 'llm',
    run: () => {
      if (!envFlags.boolFlag('MEMDA_VOICE_FEEDBACK', true)) return { skipped: 'flag_off' };
      return run({
        log,
        deps: { recordEditPair, scanAcceptedFinals: deps.scanAcceptedFinals || null },
      });
    },
    intervalMs: DAY_MS,
    pool: 'llm_background',
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: VOICE_FEEDBACK_START_DELAY_MS,
    onError: (err) => log.error('[voice-feedback] Error:', err.message),
  };
}

/**
 * agent.js calls this once: every descriptor of the voice loop, so main() does not grow with each
 * new job's registration.
 *
 * The two router jobs register here too. `route-examples` is
 * placement 'host' — its input is THIS node's CTM transcript — so it is NOT wrapped in `runIfHome`;
 * `router-calibration` is placement 'home' and wraps itself, so it is passed `runIfHome`. Both
 * descriptors are required LAZILY (like voice-feedback's own run), so this module's load graph gains
 * no new edge to brain.js.
 */
function registerWritingPairsJob({ scheduler, runIfHome, log, deps } = {}) {
  const routeExamples = require('./route-examples');
  const routerCalibration = require('./router-calibration');
  return [
    // `writing-pairs-build` is deliberately NOT registered here. It is WORKER-ROUTED, and the
    // structural descriptor pins read a worker job's registration out of the SOURCE of agent.js /
    // memory/memory-jobs.js only (tests/scheduler-descriptor-contract.test.js's SOURCE), so a
    // descriptor call from this file is invisible to them — the reason the job was missing from the
    // pinned worker set. It registers instead in memory/memory-jobs.js::registerMemoryJobs, as a
    // literal block that spreads THIS file's `writingPairsJobDescriptor` in, so the behaviour below is
    // still the one definition.
    scheduler.register(voiceFreshnessJobDescriptor({ runIfHome, log })),
    scheduler.register(voiceFeedbackJobDescriptor({ runIfHome, log, deps })),
    scheduler.register(routeExamples.routeExamplesJobDescriptor({ log })),
    scheduler.register(routerCalibration.routerCalibrationJobDescriptor({ runIfHome, log })),
    // The daily `writing-rules` job. LAZY require, like voice-feedback's own run, so
    // this module's load graph gains no new edge.
    scheduler.register(require('./writing-rules').writingRulesJobDescriptor({ runIfHome, log, deps })),
    // The daily `routing-rules` job — the learned
    // routing rules, read from every box's lane-outcome ledger over the closed `lane_outcomes.list` op.
    // LAZY require, like the writing-rules line above, so this module's load graph gains no new edge.
    scheduler.register(require('./routing-rules').routingRulesJobDescriptor({ runIfHome, log, deps })),
  ];
}

module.exports = {
  NEUTRALIZE_PROMPT,
  PAIRS_BUDGET,
  PAIR_SURFACES,
  selectPackPairs,
  PAIR_TARGET,
  HELDOUT_SHARE,
  BATCH,
  PACK_K,
  REGISTERS,
  MAX_REPLY_TOKENS,
  EDIT_PAIR_MAX_CHARS,
  // The floor `recordEditPair` refuses on and the ONE origin it applies to, exported so
  // memory/relabel-backfill.js's `edit_pair_floor` step revokes exactly the rows the guard refuses
  // (one definition, not two).
  MIN_SENTENCE_WORDS,
  EDIT_FLOOR_ORIGIN,
  promptSha,
  writingPairsEnabled,
  // The per-row owner filter, the sha helper and the production LLM seam, exported so
  // memory/writing-message-pairs.js reuses them instead of keeping its own copies.
  ownerRowText,
  sha256Hex,
  defaultComplete,
  pairSourceId,
  splitOf,
  digitKey,
  parseStringArray,
  farthestPointOrder,
  candidateUnits,
  countLivePairs,
  livePairCounts,
  planBuild,
  buildTargetFor,
  buildPairs,
  recordEditPair,
  selectPairs,
  refreshProfiles,
  scorerTrainingInWorker,
  WRITING_PAIRS_JOB,
  writingPairsJobDescriptor,
  // The worker-thread entry lib/scheduler-worker-jobs.js dispatches to.
  runWritingPairsWorkerJob,
  VOICE_FRESHNESS_JOB,
  voiceFreshnessJobDescriptor,
  VOICE_FEEDBACK_JOB,
  voiceFeedbackJobDescriptor,
  registerWritingPairsJob,
};
