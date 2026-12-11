'use strict';

// The WHOLE-MESSAGE eval and the per-surface serve record it writes.
//
// Prompt-only serving must be MEASURED, not assumed. Content is HELD FIXED: every
// arm is handed the SAME held-out item's CONTENT BRIEF (the neutral side), never the original, and
// is asked to write the whole message. A score difference between arms is therefore FORM, not facts.
// The metric is whole-message chrF (lib/chrf.js — the n-gram metric, competitive on
// long references), with three structure distances beside it. No LLM judge gates anything.
//
// The harness mirrors the sentence eval (memory/writing-eval.js): it selects the pack's OWN context
// (`orderPairs` + `withinPairsBudget`, so A1 IS "today's pack" and not a second copy of it), builds
// each arm's prompt through the pack's own renderer (`buildPrompt`), calls the injected
// `complete(messages, { maxTokens })` seam (never a model id), seeds the bootstrap and reports
// mean / ci95 / wins. Unlike the sentence eval it runs one item per call: a whole message is the
// unit, and A2/A4's context is selected PER ITEM (`selectMessagePairs({ content: brief })`), so a
// batch would have to carry a per-item layer the pack never serves.
//
// The layer reaches a drafter only through a stored per-surface record from this eval. The
// record carries the CONTENT-BRIEF PROMPT SHA it was measured under and `built_at` (the newest
// message-pair row's timestamp at eval time). `readMessageServeVerdict` returns null — nothing is
// served — when there is no record, when the prompt sha has changed, or when a message-pair row newer
// than `built_at` exists (the pair store moved after the measurement). The write goes through the
// brain WRITE SEAM (`loops/brain-write.js` `brainWrite('setKv', …)`, the door `_runServeGate`
// (memory/writing-rules.js:1175) writes through), never a raw write on a read handle.
//
// Privacy: nothing here returns or logs an item's text — the result is counts, labels and
// numbers only.
//
// Test-reach ratchet: `renderMessageLayer`, `readMessageServeVerdict` and
// `newestMessageTimestamp` are re-exported from memory/writing-message-read.js (a leaf reaching no cycle
// member). Behaviour is unchanged; the definitions moved whole.

const { brainWrite } = require('../loops/brain-write');
const { sentenceChrf } = require('../lib/chrf');
const { registerOfPairSurface, rowFamily } = require('../lib/exemplar-text');
const { selectRowsById } = require('./owner-rows');
const { orderPairs, withinPairsBudget } = require('./writing-pair-order');
const { selectMessagePairs, briefPromptSha } = require('./writing-message-pairs');
const {
  structureProfile, structureFeatures, normalizeForm, STRUCTURE_SHORT_LINE_WORDS,
} = require('./writing-structure');
const {
  buildPrompt, parseStringArray, normalizeCompletion, pairedBootstrap, MIN_HELDOUT,
} = require('./writing-eval');
// Test-reach ratchet: the render + serve-verdict READ path MOVED to
// memory/writing-message-read.js (a cycle-free leaf the pack can reach). Re-exported below; the
// definitions moved whole. The WRITE path (`storeMessageServeRecord` -> brainWrite) stays here.
const {
  MESSAGE_PAIRS_HEADER, MESSAGE_STRUCTURE_HEADER, MESSAGE_SERVE_KEY,
  countWords, normalizeSurface: normalizeSurfaceRead, parseMetadata,
  renderMessageLayer, renderStructureProfile, newestMessageTimestamp, messageServeMap,
  readMessageServeVerdict,
} = require('./writing-message-read');

// ---------------------------------------------------------------- constants

const VOICE_SOURCE = 'memda-writing';
const PAIR_TYPE = 'writing_pair';
const MESSAGE_UNIT = 'message';

// The five arms. A0 is the brief alone; A1 is today's pack; A2–A4 add the message layer.
const ARMS = Object.freeze(['A0', 'A1', 'A2', 'A3', 'A4']);
// The arms the serve decision reads (each vs A1). A0/A1 are reported but never gate.
const GATED_ARMS = Object.freeze(['A2', 'A3', 'A4']);

const DEFAULT_SEEDS = Object.freeze([1, 2, 3]);
const DEFAULT_K = 4;

// One row per (arm, item) call: a whole message is the unit, so a handful of held-out items is the
// normal run. The reply is the sentence harness's own JSON array (of one), parsed by the same helper.
const MAX_TOKENS = 4000;

// A "short" last line: the SAME bound the structure profile uses. Imported, not restated, so
// `closer_match` and the served profile can never drift apart. Kept as an export alias below.
const SHORT_LINE_WORDS = STRUCTURE_SHORT_LINE_WORDS;

// Seed streams, distinct from the sentence eval's so a seed means the same thing on every run.
const SEED_BOOTSTRAP = 0xb5297a4d;
const SEED_POOLED = 0x68e31da4;

// The message layer's ONE render headers and the serve-record kv key come from
// memory/writing-message-read.js (moved whole) and are re-exported below.

const MESSAGE_ROW_LIMIT = 5000;

// ---------------------------------------------------------------- small primitives

function mean(values) {
  if (!values.length) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** The build/read key on a SURFACE; the message-eval spelling of the shared normalizer. */
function normalizeSurface(surface) {
  return normalizeSurfaceRead(surface, 'writing-message-eval');
}

// ---------------------------------------------------------------- item + pack reads

/**
 * The surface's HELD-OUT message pairs: `unit:'message'`, the surface's register, the
 * CURRENT brief prompt sha, `split:'heldout'`, not revoked. One item is one content brief (the
 * neutral side) and the owner's whole message (the original). Newest first.
 *
 * @param {object} db an open brain handle (read)
 * @param {string} surface
 * @returns {Array<{brief:string, original:string, timestamp:string}>}
 */
function loadHeldoutMessagePairs(db, surface) {
  const register = registerOfPairSurface(surface);
  let rows;
  try {
    rows = db.prepare(
      `SELECT id, content, timestamp, metadata FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND json_extract(metadata, '$.unit') = ?
          AND json_extract(metadata, '$.built_with.prompt_sha') = ?
          AND json_extract(metadata, '$.split') = 'heldout'
          AND json_extract(metadata, '$.revoked_at') IS NULL
        ORDER BY timestamp DESC, id DESC
        LIMIT ?`,
    ).all(VOICE_SOURCE, PAIR_TYPE, register, MESSAGE_UNIT, briefPromptSha(), MESSAGE_ROW_LIMIT);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no held-out message pairs
    return [];
  }
  const items = [];
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (!meta) continue;
    const brief = typeof meta.neutral === 'string' ? meta.neutral : '';
    const original = String(row.content ?? '');
    if (!brief.trim() || !original.trim()) continue;
    items.push({ brief, original, timestamp: String(row.timestamp ?? '') });
  }
  return items;
}

/**
 * The SENTENCE train pairs the pack would serve for this surface — A1's context. Identical to
 * `memory/writing-eval.js` `loadPairsFromBrain` + `orderPairs`/`withinPairsBudget`, EXCEPT that
 * `unit:'message'` rows are excluded: the message layer is the thing under test, and a held-out
 * message row leaking into A1's prompt would hand A1 the answer. Order and budget are the
 * pack's ONE order/budget (`writing-pair-order.js`), so A1 is "today's pack", not a copy of it.
 *
 * @param {object} db an open brain handle
 * @param {string} surface
 * @param {number} k the pack's pair count for this run
 * @returns {object[]} the pairs `buildPrompt` is shown
 */
function loadSentenceTrainPairs(db, surface, k) {
  const register = registerOfPairSurface(surface);
  let rows;
  try {
    rows = db.prepare(
      `SELECT id, content, timestamp, metadata FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND (json_extract(metadata, '$.unit') IS NULL OR json_extract(metadata, '$.unit') <> ?)
          AND json_extract(metadata, '$.revoked_at') IS NULL`,
    ).all(VOICE_SOURCE, PAIR_TYPE, register, MESSAGE_UNIT);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no sentence pairs
    return [];
  }
  const candidates = [];
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (!meta) continue;
    if (meta.split !== 'train') continue;
    const original = String(row.content ?? '');
    const neutral = typeof meta.neutral === 'string' ? meta.neutral : '';
    if (!original.trim() || !neutral.trim()) continue;
    candidates.push({ row, meta, original, neutral });
  }
  const sourceRows = selectRowsById(db, candidates.map((entry) => entry.meta.source_memory_id));
  const entries = candidates.map((entry) => ({
    id: String(entry.row.id),
    neutral: entry.neutral,
    original: entry.original,
    origin: typeof entry.meta.origin === 'string' && entry.meta.origin ? entry.meta.origin : 'synthetic',
    family: rowFamily(sourceRows.get(String(entry.meta.source_memory_id)) || {}),
    fp_rank: entry.meta.fp_rank,
    timestamp: String(entry.row.timestamp ?? ''),
  }));
  return withinPairsBudget(orderPairs(entries, surface).slice(0, Math.max(0, Math.floor(Number(k) || 0))));
}

// `newestMessageTimestamp`, `renderStructureProfile` and `renderMessageLayer` moved to
// memory/writing-message-read.js (re-exported below).

// ---------------------------------------------------------------- prompt assembly

/**
 * One arm's prompt: the pack's own renderer (`buildPrompt`) over the pack's own selection, with the
 * message layer spliced in just before the `Inputs:` section — after the shown pairs, before the
 * brief. With no layer this IS `buildPrompt`'s text, byte for byte.
 */
function messagePrompt({ trainPairs, layer, brief }) {
  const base = buildPrompt({ trainPairs, inputs: [brief], profile: null });
  if (!layer) return base;
  const marker = '\nInputs:\n';
  const at = base.indexOf(marker);
  if (at === -1) return `${base}\n\n${layer}`;
  return `${base.slice(0, at)}\n\n${layer}${base.slice(at)}`;
}

/** One (arm, item) call: the sentence harness's reply contract is a JSON array of strings. */
async function runOne({ complete, prompt }) {
  const normalized = normalizeCompletion(await complete([{ role: 'user', content: prompt }], { maxTokens: MAX_TOKENS }));
  const parsed = parseStringArray(normalized.content);
  return parsed && parsed.length === 1 ? parsed[0] : null;
}

// ---------------------------------------------------------------- metrics

/** 4's `closer_match`: both last lines short (<= SHORT_LINE_WORDS) and equal once normalized. */
function closerMatch(outputFeatures, originalFeatures) {
  if (countWords(outputFeatures.last_line) > SHORT_LINE_WORDS) return 0;
  if (countWords(originalFeatures.last_line) > SHORT_LINE_WORDS) return 0;
  const left = normalizeForm(outputFeatures.last_line);
  const right = normalizeForm(originalFeatures.last_line);
  if (!left || !right) return 0;
  return left === right ? 1 : 0;
}

/** The four per-output metrics, or null for an unusable output. Texts never leave here. */
function outputMetrics(output, original) {
  if (typeof output !== 'string' || !output.trim()) return null;
  const of = structureFeatures(output);
  const rf = structureFeatures(original);
  return {
    chrf: sentenceChrf(output, original),
    para_abs: Math.abs(of.paragraphs - rf.paragraphs),
    // A ratio needs words on both sides; a zero-word side has no length signal (null, not Infinity).
    len_log: of.words > 0 && rf.words > 0 ? Math.abs(Math.log(of.words / rf.words)) : null,
    closer_match: closerMatch(of, rf),
  };
}

/** chrF of one output against one original, or null when the output is unusable. */
function chrfOf(output, original) {
  if (typeof output !== 'string' || !output.trim()) return null;
  return sentenceChrf(output, original);
}

/** One arm's metric values over the scored items (nulls skipped); `n` counts contributing items. */
function metricValues(outputs, items) {
  const acc = { chrf: [], para_abs: [], len_log: [], closer_match: [] };
  let n = 0;
  items.forEach((item, index) => {
    const metrics = outputMetrics(outputs[index], item.original);
    if (!metrics) return;
    n += 1;
    acc.chrf.push(metrics.chrf);
    acc.para_abs.push(metrics.para_abs);
    if (metrics.len_log != null) acc.len_log.push(metrics.len_log);
    acc.closer_match.push(metrics.closer_match);
  });
  return {
    n,
    chrf: round(mean(acc.chrf)),
    para_abs: round(mean(acc.para_abs)),
    len_log: round(mean(acc.len_log)),
    closer_match: round(mean(acc.closer_match)),
    _values: acc,
  };
}

/**
 * The per-item chrF delta of `armChrf` minus `a1Chrf`, ITEM-ALIGNED (length = item count, `null` at
 * an item where either output was unusable). Alignment is what lets the pooled pass average the same
 * item across seeds.
 */
function itemDeltas(armChrf, a1Chrf) {
  return a1Chrf.map((b, index) => {
    const a = armChrf[index];
    return a == null || b == null ? null : a - b;
  });
}

/** The usable (non-null) values of a delta array, the sample `pairedBootstrap` reads. */
function usable(values) {
  return values.filter((value) => value != null);
}

/**
 * The POOLED deltas, ONE per held-out ITEM: each item's mean arm-minus-A1 delta over the seeds where
 * both outputs were usable; an item with none is skipped. Pooling seeds×items would count every item
 * once per seed (pseudo-replication) and shrink the ci95 the serve gate reads, so it is not done.
 */
function pooledItemDeltas(perSeedItemDeltas) {
  const itemCount = perSeedItemDeltas.reduce((max, arr) => Math.max(max, arr.length), 0);
  const out = [];
  for (let index = 0; index < itemCount; index += 1) {
    const values = [];
    for (const seedDeltas of perSeedItemDeltas) {
      const value = seedDeltas[index];
      if (value != null) values.push(value);
    }
    if (values.length) out.push(mean(values));
  }
  return out;
}

/** One delta's reported numbers: mean, ci95 and wins (paired bootstrap, seeded). */
function deltaStats(deltas, seed) {
  const raw = pairedBootstrap(deltas, { seed });
  return {
    mean: round(raw.mean),
    ci95: [round(raw.ci95[0]), round(raw.ci95[1])],
    wins: raw.wins,
    n: deltas.length,
  };
}

// ---------------------------------------------------------------- the eval

/**
 * The whole-message eval for one surface.
 *
 * The SAME `MIN_HELDOUT` floor the sentence eval (memory/writing-eval.js) refuses on. When
 * the surface has fewer than `MIN_HELDOUT` held-out message pairs there is nothing to judge, so the
 * harness returns BEFORE any `complete` call with `n: 0`, `available` and `insufficient` (the reason),
 * which the job reads as `eval: 'insufficient'` and stores nothing.
 *
 * @param {object} opts
 * @param {string} opts.surface            the PAIR surface (`chat|email|text|document`)
 * @param {object} opts.brainDb            an open brain handle (read)
 * @param {Function} opts.complete         LLM seam: `async (messages, { maxTokens }) -> string |
 *                                         { content, model }`. No model id lives here.
 * @param {number[]} [opts.seeds]          seeds (default [1,2,3]); each runs every arm and seeds its
 *                                         own bootstrap
 * @param {number} [opts.k]                message pairs (A2/A4) and sentence pairs (A1) per arm
 * @param {number|null} [opts.n]           cap the held-out items (null = all)
 * @returns {Promise<object>} counts, labels and numbers only — never an item's text. On the
 *   below-`MIN_HELDOUT` refusal: `n: 0`, `available` and `insufficient` (the reason string).
 */
async function runMessageEval({ surface, brainDb, complete, seeds = DEFAULT_SEEDS, k = DEFAULT_K, n = null } = {}) {
  if (typeof complete !== 'function') {
    throw new TypeError('runMessageEval requires a complete(messages, { maxTokens }) function');
  }
  const surf = normalizeSurface(surface);
  if (!brainDb || typeof brainDb.prepare !== 'function') {
    throw new TypeError('runMessageEval requires an open brainDb handle');
  }
  const seedList = Array.isArray(seeds) && seeds.length ? seeds.map((value) => Number(value)) : DEFAULT_SEEDS.slice();
  const cap = Number.isInteger(n) ? Math.max(0, n) : null;
  const kCount = Math.max(0, Math.floor(Number(k) || 0));
  const pairs = loadHeldoutMessagePairs(brainDb, surf);
  const available = pairs.length;

  // ONE rule for both layers: below MIN_HELDOUT held-out message pairs the harness refuses
  // to judge — no arm runs, no `complete` call, nothing is stored. Same reason form as
  // memory/writing-eval.js `insufficientVerdict` (`${heldout.length} held-out pairs < ${MIN_HELDOUT}`).
  if (available < MIN_HELDOUT) {
    return {
      surface: surf,
      k: kCount,
      n: 0,
      available,
      seeds: seedList,
      calls: 0,
      prompt_sha: briefPromptSha(),
      built_at: newestMessageTimestamp(brainDb, surf),
      insufficient: `${available} held-out pairs < ${MIN_HELDOUT}`,
    };
  }

  const items = cap === null ? pairs : pairs.slice(0, cap);

  const trainPairs = loadSentenceTrainPairs(brainDb, surf, kCount);
  const structure = structureProfile({ surface: surf, brainDb: brainDb });

  const pooledMetrics = {};
  const pooledPerSeedItemDeltas = {};
  for (const arm of ARMS) {
    pooledMetrics[arm] = { chrf: [], para_abs: [], len_log: [], closer_match: [] };
    pooledPerSeedItemDeltas[arm] = [];
  }
  const perSeed = {};
  let calls = 0;

  for (const seed of seedList) {
    const values = { A0: [], A1: [], A2: [], A3: [], A4: [] };
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const mp = selectMessagePairs({ surface: surf, k: kCount, content: item.brief, brainDb });
      const prompts = {
        A0: messagePrompt({ trainPairs: [], layer: null, brief: item.brief }),
        A1: messagePrompt({ trainPairs, layer: null, brief: item.brief }),
        A2: messagePrompt({ trainPairs, layer: renderMessageLayer({ messagePairs: mp }), brief: item.brief }),
        A3: messagePrompt({ trainPairs, layer: renderMessageLayer({ structure }), brief: item.brief }),
        A4: messagePrompt({ trainPairs, layer: renderMessageLayer({ messagePairs: mp, structure }), brief: item.brief }),
      };
      for (const arm of ARMS) {
        values[arm].push(await runOne({ complete, prompt: prompts[arm] }));
        calls += 1;
      }
    }

    // One per-item chrF vector per arm, computed once and reused by the per-seed and pooled passes.
    const chrf = {};
    for (const arm of ARMS) chrf[arm] = items.map((item, index) => chrfOf(values[arm][index], item.original));

    const arms = {};
    for (const arm of ARMS) {
      const metrics = metricValues(values[arm], items);
      const { _values: metricList, ...reported } = metrics;
      arms[arm] = reported;
      for (const name of Object.keys(pooledMetrics[arm])) pooledMetrics[arm][name].push(...metricList[name]);
    }
    const deltas = {};
    for (const arm of ARMS) {
      const perItem = itemDeltas(chrf[arm], chrf.A1);
      deltas[arm] = deltaStats(usable(perItem), (seed >>> 0) ^ SEED_BOOTSTRAP);
      pooledPerSeedItemDeltas[arm].push(perItem);
    }
    perSeed[seed] = { n: items.length, arms, deltas };
  }

  const pooledArms = {};
  for (const arm of ARMS) {
    pooledArms[arm] = {
      n: pooledMetrics[arm].chrf.length,
      chrf: round(mean(pooledMetrics[arm].chrf)),
      para_abs: round(mean(pooledMetrics[arm].para_abs)),
      len_log: round(mean(pooledMetrics[arm].len_log)),
      closer_match: round(mean(pooledMetrics[arm].closer_match)),
    };
  }
  // Pooled deltas are ONE per item (the mean of that item's per-seed deltas), so `n` is the item
  // count and `pairedBootstrap` never sees a repeated item — the fix for the pseudo-replicated ci95.
  const pooled = { n: items.length, arms: pooledArms, deltas: {} };
  for (const arm of ARMS) pooled.deltas[arm] = deltaStats(pooledItemDeltas(pooledPerSeedItemDeltas[arm]), SEED_POOLED);

  return {
    surface: surf,
    k: kCount,
    n: items.length,
    available,
    seeds: seedList,
    calls,
    prompt_sha: briefPromptSha(),
    built_at: newestMessageTimestamp(brainDb, surf),
    per_seed: perSeed,
    pooled,
  };
}

// ---------------------------------------------------------------- the serve decision

/**
 * The serve verdict from a `runMessageEval` result. The best of A2/A3/A4 by
 * POOLED chrF delta vs A1, among those whose ci95 lower bound is > 0; a tie keeps the smaller layer
 * (A2 before A4). A2 serves message pairs, A3 the structure profile, A4 both, none neither.
 *
 * Defence in depth: a result judged on fewer than `MIN_HELDOUT` held-out items is not a
 * serve basis — the same floor the sentence eval refuses on — so nothing is served even when a
 * ci95 lower bound happens to clear 0. `runMessageEval` already refuses below the floor; this
 * guards a caller that hands `decideMessageServe` a result directly.
 *
 * @param {object} result a `runMessageEval` result
 * @returns {{serve_message_pairs:boolean, serve_structure:boolean, arm:string|null,
 *   delta:number|null, ci95_low:number|null, n:number}}
 */
function decideMessageServe(result) {
  const n = result && Number.isInteger(result.n) ? result.n : 0;
  const deltas = result && result.pooled && result.pooled.deltas ? result.pooled.deltas : {};
  if (n < MIN_HELDOUT) {
    return { serve_message_pairs: false, serve_structure: false, arm: null, delta: null, ci95_low: null, n };
  }
  const candidates = [
    { arm: 'A2', serve_message_pairs: true, serve_structure: false },
    { arm: 'A3', serve_message_pairs: false, serve_structure: true },
    { arm: 'A4', serve_message_pairs: true, serve_structure: true },
  ];
  let best = null;
  for (const candidate of candidates) {
    const delta = deltas[candidate.arm];
    if (!delta || !Array.isArray(delta.ci95) || !(delta.ci95[0] > 0)) continue;
    if (!best || delta.mean > best.mean) best = { ...candidate, mean: delta.mean, ci95_low: delta.ci95[0], n: delta.n };
  }
  if (!best) {
    return { serve_message_pairs: false, serve_structure: false, arm: null, delta: null, ci95_low: null, n };
  }
  return {
    serve_message_pairs: best.serve_message_pairs,
    serve_structure: best.serve_structure,
    arm: best.arm,
    delta: round(best.mean),
    ci95_low: round(best.ci95_low),
    n: best.n,
  };
}

// ---------------------------------------------------------------- the serve record

/** The whole serve map from the open brain handle this module is given (a raw kv store, or a brain). */
/**
 * Store one surface's serve record, keyed per surface in the ONE map the writing jobs use, and
 * written through the brain WRITE SEAM (`brainWrite('setKv', …)`, the door `_runServeGate` writes
 * through) so a record is never a raw write on a read handle. The record carries the content-brief
 * prompt sha it was measured under and `built_at` (the newest message-pair row's timestamp at eval
 * time; a caller may pass `record.built_at` to pin the moment the eval actually ran).
 *
 * @param {{surface:string, record:object, brainDb:object}} args
 * @returns {Promise<object>} the record as stored
 */
async function storeMessageServeRecord({ surface, record, brainDb } = {}) {
  const surf = normalizeSurface(surface);
  if (!brainDb || typeof brainDb.prepare !== 'function') {
    throw new TypeError('storeMessageServeRecord requires an open brainDb handle');
  }
  const db = brainDb;
  const incoming = record && typeof record === 'object' ? record : {};
  const builtAt = incoming.built_at || newestMessageTimestamp(db, surf);
  const payload = {
    ...incoming,
    surface: surf,
    prompt_sha: briefPromptSha(),
    built_at: builtAt || null,
    stored_at: new Date().toISOString(),
  };
  const current = messageServeMap(db);
  const map = current && typeof current === 'object' ? { ...current } : {};
  map[surf] = payload;
  await brainWrite('setKv', MESSAGE_SERVE_KEY, JSON.stringify(map));
  return payload;
}

// `readMessageServeVerdict` (and its `messageServeMap` helper) moved to memory/writing-message-read.js
// (re-exported below).

module.exports = {
  runMessageEval,
  decideMessageServe,
  renderMessageLayer,
  storeMessageServeRecord,
  readMessageServeVerdict,
  // primitives the tests and later modules read
  loadHeldoutMessagePairs,
  loadSentenceTrainPairs,
  newestMessageTimestamp,
  outputMetrics,
  ARMS,
  GATED_ARMS,
  DEFAULT_SEEDS,
  DEFAULT_K,
  MIN_HELDOUT,
  MESSAGE_PAIRS_HEADER,
  MESSAGE_STRUCTURE_HEADER,
  MESSAGE_SERVE_KEY,
  SHORT_LINE_WORDS,
};
