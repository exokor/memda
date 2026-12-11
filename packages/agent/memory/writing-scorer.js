'use strict';

// The per-user, per-register register scorer.
//
// THIS SCORE IS A WARNING, NEVER A TARGET. A logistic regression on sentence
// embeddings can separate the originals (label 1) from their neutral paraphrases (label 0), but the
// score is GAMEABLE: a generic "sound human" rewrite can score well against the originals while moving
// AWAY from their wording. Nothing here may therefore rank, select or rewrite a draft; the check
// reports the score as a note and never as a violation.
//
// NO HAND-WRITTEN STYLE KNOWLEDGE. The only style signal is what the logistic regression learns
// from the pair store (`packages/agent/memory/writing-pairs.js` rows). No phrase list, no detector, no rule.
//
// Storage (no new table): one `memories` row per register, latest wins --
//   source='memda-writing', memory_type='writing_scorer', content=<one-line summary>,
//   metadata={ register, features:'embedding'|'tfidf', embed_model, weights, bias, vocab?, idf?,
//              trained_on:{pairs}, heldout_baseline:{frac_human,p10}, pairwise_acc_cv, version,
//              trained_at }
// The row is written through the SAME `writeMemoryRow` door the pair store uses (voice-rows.js).

const brain = require('../brain');
// The ONE `memories` write door, shared with the pair store so `memda-writing` rows never grow a
// second writer.
const { writeMemoryRow } = require('./voice-rows');

// The register vocabulary. The list is repeated here (not required from writing-pairs.js) because
// writing-pairs.js requires THIS file for the weekly job -- one direction only, so the static
// dependency walk stays acyclic.
const REGISTERS = Object.freeze(['message', 'document']);
const MESSAGE_REGISTER = 'message';

const SCORER_SOURCE = 'memda-writing';
const SCORER_TYPE = 'writing_scorer';
const SCORER_VERSION = 1;

// Below this a scorer is not trained at all (`too_few_pairs`).
const MIN_TRAIN_PAIRS = 40;
// The TF-IDF vocabulary is the most frequent 4,000 terms, L2-normalized.
const TFIDF_VOCAB_SIZE = 4000;
// L2-regularized logistic regression, λ = 1/C with C = 1, batch gradient descent, lr 0.1,
// ≤ 3,000 iterations, stop when the loss changes by < 1e-6. Zero init and a fixed sample order make
// it deterministic.
const LR_LAMBDA = 1;
const LR_LEARNING_RATE = 0.1;
const LR_MAX_ITERATIONS = 3000;
const LR_TOLERANCE = 1e-6;
const LOG_EPSILON = 1e-12;

// 5-fold CV split BY PAIR -- a pair's original and its neutral are ALWAYS in the same fold.
const CV_FOLDS = 5;
// A paragraph is a blank-line-separated block of at least this many words (a fragment is not prose).
const MIN_PARAGRAPH_WORDS = 6;
// The 10th-percentile baseline: the held-out originals sorted ascending, at this rank.
const BASELINE_PERCENTILE = 0.1;

const WORDS_RE = /[a-z0-9]+/g;
const WHITESPACE_RE = /\s+/;
const PARAGRAPH_SPLIT_RE = /\n[ \t]*\n/;

function normalizeRegister(register) {
  const value = String(register ?? '').trim().toLowerCase();
  if (!REGISTERS.includes(value)) {
    throw new TypeError(`writing-scorer: register must be one of ${REGISTERS.join('|')} (got ${JSON.stringify(register)})`);
  }
  return value;
}

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // REPORT: no brain on this host -> the caller sees too_few_pairs / no_scorer, never a throw.
    return null;
  }
}

function parseMetadata(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a legacy/unparsable metadata blob is not a scorer row; it is skipped, never guessed
    return null;
  }
}

// --- the pair store, read for training ----------------------------------------------------------

/**
 * The live training pairs of one register: `split:'train'`, not revoked. `content` is the ORIGINAL
 * (label 1) and `metadata.neutral` its neutral paraphrase (label 0). A row without a usable neutral
 * is skipped -- an unpaired original would bias the fit toward the positive class.
 *
 * @param {object} db
 * @param {string} register
 * @returns {Array<{original:string, neutral:string}>}
 */
function loadTrainPairs(db, register) {
  let rows;
  try {
    rows = db.prepare(
      `SELECT content, metadata FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND json_extract(metadata, '$.split') = 'train'
          AND json_extract(metadata, '$.revoked_at') IS NULL`,
    ).all(SCORER_SOURCE, 'writing_pair', register);
  } catch {
    // expected: a brain without the memories table (bootstrap) or without json_extract support
    return [];
  }
  const pairs = [];
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    const original = String(row.content ?? '').trim();
    const neutral = meta && typeof meta.neutral === 'string' ? meta.neutral.trim() : '';
    if (!original || !neutral) continue;
    pairs.push({ original, neutral });
  }
  return pairs;
}

/** The live held-out ORIGINALS: the owner's own words the scorer never trains on (leak guard). */
function loadHeldoutOriginals(db, register) {
  let rows;
  try {
    rows = db.prepare(
      `SELECT content FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND json_extract(metadata, '$.split') = 'heldout'
          AND json_extract(metadata, '$.revoked_at') IS NULL`,
    ).all(SCORER_SOURCE, 'writing_pair', register);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no held-out originals
    return [];
  }
  return rows.map((row) => String(row.content ?? '').trim()).filter(Boolean);
}

// --- the features ---------------------------------------------------------------------------

/**
 * Production `embed`: `packages/agent/embeddings.js batchComputeEmbeddings` with the ACTIVE provider, plus
 * the active model's name. The name rides on the result (never on a value baked in here) so a
 * scorer trained under one embedding model can refuse a draft scored under another.
 *
 * @param {string[]} texts
 * @returns {Promise<{vectors:number[][], model:string|null}|null>}
 */
async function defaultEmbed(texts) {
  const embeddings = require('../embeddings'); // a literal specifier: the static walk follows it
  const vectors = await embeddings.batchComputeEmbeddings(texts);
  if (!Array.isArray(vectors) || !vectors.length) return null;
  const info = embeddings.getActiveEmbeddingModelInfo();
  const model = info && typeof info.model === 'string' && info.model ? info.model : null;
  return { vectors, model };
}

/** The normal form of one `embed(texts)` answer, or null when the caller gave nothing usable. */
function normalizeEmbedResult(result, expected) {
  const vectors = Array.isArray(result) ? result : (result && Array.isArray(result.vectors) ? result.vectors : null);
  if (!vectors || vectors.length !== expected) return null;
  if (!vectors.every((vector) => Array.isArray(vector) && vector.length)) return null;
  const model = result && !Array.isArray(result) && typeof result.model === 'string' && result.model
    ? result.model
    : null;
  return { vectors, model };
}

/** One embed call, normalized; a missing seam, a throw, or an unusable answer is `null` (fallback). */
async function tryEmbed(embed, texts) {
  if (typeof embed !== 'function') return null;
  try {
    return normalizeEmbedResult(await embed(texts), texts.length);
  } catch {
    // REPORT: an embedder that is down falls back to TF-IDF, and the scorer row is labelled
    // `features:'tfidf'` so a later reader knows the score is lexical, not semantic.
    return null;
  }
}

/** Lowercase word unigrams. Punctuation and case are dropped; nothing else is interpreted. */
function tokenize(text) {
  return String(text ?? '').toLowerCase().match(WORDS_RE) || [];
}

/** The term set of one text: its unigrams plus its adjacent word bigrams. */
function termsOf(text) {
  const words = tokenize(text);
  const terms = [];
  for (let i = 0; i < words.length; i += 1) {
    terms.push(words[i]);
    if (i + 1 < words.length) terms.push(`${words[i]} ${words[i + 1]}`);
  }
  return terms;
}

/** The 4,000 most frequent terms of the training texts (ties broken lexicographically: fixed order). */
function buildTfidfModel(texts) {
  const docs = texts.map(termsOf);
  const documentFrequency = new Map();
  const totalFrequency = new Map();
  for (const terms of docs) {
    for (const term of new Set(terms)) documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
    for (const term of terms) totalFrequency.set(term, (totalFrequency.get(term) || 0) + 1);
  }
  const vocab = [...totalFrequency.keys()]
    .sort((a, b) => {
      const byCount = totalFrequency.get(b) - totalFrequency.get(a);
      if (byCount !== 0) return byCount;
      return a < b ? -1 : (a > b ? 1 : 0);
    })
    .slice(0, TFIDF_VOCAB_SIZE);
  const n = docs.length || 1;
  // Smoothed idf, the standard form: ln((1 + N) / (1 + df)) + 1.
  const idf = vocab.map((term) => Math.log((1 + n) / (1 + (documentFrequency.get(term) || 0))) + 1);
  return { vocab, idf };
}

/** One text as an L2-normalized tf*idf vector over a fixed model. Unknown terms contribute nothing. */
function tfidfVector(text, model, index) {
  const vector = new Float64Array(model.vocab.length);
  for (const term of termsOf(text)) {
    const position = index.get(term);
    if (position === undefined) continue;
    vector[position] += 1;
  }
  let norm = 0;
  for (let i = 0; i < vector.length; i += 1) {
    vector[i] *= model.idf[i];
    norm += vector[i] * vector[i];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
  return vector;
}

/** The position map for a stored vocabulary. Built once per scoring call, never cached globally. */
function indexOfVocab(vocab) {
  const index = new Map();
  for (let i = 0; i < vocab.length; i += 1) index.set(String(vocab[i]), i);
  return index;
}

// --- the model ------------------------------------------------------------------------------

/** Numerically safe sigmoid (the two branches keep exp() inside its range for large |z|). */
function sigmoid(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const value = Math.exp(z);
  return value / (1 + value);
}

/**
 * L2-regularized logistic regression by batch gradient descent: λ = 1/C with C = 1, learning
 * rate 0.1, at most 3,000 iterations, stopped early when the loss changes by less than 1e-6. Zero
 * init, fixed sample order, plain Float64Array arithmetic -- the same input always gives the same
 * weights, which is what the determinism assertion measures.
 *
 * @param {Float64Array[]} features
 * @param {number[]} labels
 * @param {number[]} indices the sample rows this fit sees (all rows for the full model, a fold for CV)
 * @returns {{weights:Float64Array, bias:number}}
 */
function trainLogistic(features, labels, indices) {
  const length = indices.length;
  const dim = length ? features[indices[0]].length : 0;
  const weights = new Float64Array(dim);
  let bias = 0;
  if (!length || !dim) return { weights, bias };

  const gradient = new Float64Array(dim);
  let previous = Infinity;
  for (let iteration = 0; iteration < LR_MAX_ITERATIONS; iteration += 1) {
    gradient.fill(0);
    let biasGradient = 0;
    let loss = 0;
    for (let k = 0; k < length; k += 1) {
      const row = indices[k];
      const x = features[row];
      const y = labels[row];
      let z = bias;
      for (let d = 0; d < dim; d += 1) z += weights[d] * x[d];
      const predicted = sigmoid(z);
      const error = predicted - y;
      for (let d = 0; d < dim; d += 1) gradient[d] += error * x[d];
      biasGradient += error;
      loss += -(y * Math.log(predicted + LOG_EPSILON) + (1 - y) * Math.log(1 - predicted + LOG_EPSILON));
    }
    loss /= length;
    let squared = 0;
    for (let d = 0; d < dim; d += 1) squared += weights[d] * weights[d];
    loss += (LR_LAMBDA / (2 * length)) * squared;
    if (Math.abs(previous - loss) < LR_TOLERANCE) break;
    previous = loss;
    for (let d = 0; d < dim; d += 1) {
      weights[d] -= LR_LEARNING_RATE * (gradient[d] / length + (LR_LAMBDA * weights[d]) / length);
    }
    bias -= LR_LEARNING_RATE * (biasGradient / length);
  }
  return { weights, bias };
}

/** The model's logit on one feature vector -- the "score" of a paragraph or a document. */
function logit(weights, bias, vector) {
  let z = bias;
  for (let d = 0; d < weights.length; d += 1) z += weights[d] * vector[d];
  return z;
}

/**
 * 5-fold CV BY PAIR -- a pair's original and its neutral are always in the same fold, so the
 * fold model can never memorise the very comparison it is scored on. A pair is correct when the
 * held-out model scores its ORIGINAL above its NEUTRAL (a tie is not correct).
 *
 * @returns {number|null} the fraction of pairs the held-out fold scored correctly, or null when no
 *   pair could be scored (fewer pairs than folds).
 */
function pairwiseCvAccuracy(features, labels, pairCount) {
  if (pairCount < CV_FOLDS) return null;
  const correct = new Uint8Array(pairCount);
  const scored = new Uint8Array(pairCount);
  for (let fold = 0; fold < CV_FOLDS; fold += 1) {
    const trainIndices = [];
    const testPairs = [];
    for (let pair = 0; pair < pairCount; pair += 1) {
      if (pair % CV_FOLDS === fold) testPairs.push(pair);
      else {
        trainIndices.push(2 * pair, 2 * pair + 1);
      }
    }
    if (!trainIndices.length || !testPairs.length) continue;
    const model = trainLogistic(features, labels, trainIndices);
    for (const pair of testPairs) {
      const original = logit(model.weights, model.bias, features[2 * pair]);
      const neutral = logit(model.weights, model.bias, features[2 * pair + 1]);
      scored[pair] = 1;
      if (original > neutral) correct[pair] = 1;
    }
  }
  let total = 0;
  let hits = 0;
  for (let pair = 0; pair < pairCount; pair += 1) {
    if (!scored[pair]) continue;
    total += 1;
    hits += correct[pair];
  }
  return total ? hits / total : null;
}

/** The held-out ORIGINALS' own baseline -- the fraction scored above 0, and their 10th percentile. */
function heldoutBaseline(weights, bias, vectors) {
  if (!vectors.length) return { frac_human: 0, p10: null };
  const scores = vectors.map((vector) => logit(weights, bias, vector)).sort((a, b) => a - b);
  const above = scores.filter((score) => score > 0).length;
  const rank = Math.floor((scores.length - 1) * BASELINE_PERCENTILE);
  return { frac_human: above / scores.length, p10: scores[rank] };
}

// --- storage ------------------------------------------------------------------------------

const SUMMARY_DECIMALS = 3;

function scorerSummary(features, pairs, accuracy) {
  const cv = Number.isFinite(accuracy) ? Number(accuracy).toFixed(SUMMARY_DECIMALS) : 'n/a';
  return `register scorer: ${features}, ${pairs} pairs, cv ${cv}`;
}

/** The latest scorer row of one register, or null. Latest wins by timestamp, then by rowid. */
function loadScorerRow(db, register) {
  if (!db || typeof db.prepare !== 'function') return null;
  try {
    const row = db.prepare(
      `SELECT id, content, metadata, timestamp, rowid AS rank FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
        ORDER BY timestamp DESC, rowid DESC LIMIT 1`,
    ).get(SCORER_SOURCE, SCORER_TYPE, register);
    if (!row) return null;
    const metadata = parseMetadata(row.metadata);
    if (!metadata) return null;
    return { id: String(row.id), metadata };
  } catch {
    // expected: a brain without the memories table (bootstrap) has no scorer row
    return null;
  }
}

/** Latest wins: the older row of the same register is replaced, never accumulated. */
function replaceScorerRow(db, register) {
  db.prepare(
    `DELETE FROM memories
      WHERE source = ? AND memory_type = ?
        AND json_extract(metadata, '$.register') = ?`,
  ).run(SCORER_SOURCE, SCORER_TYPE, register);
}

// --- train ------------------------------------------------------------------

/**
 * Train the register scorer and store it (latest wins).
 *
 * @param {{register:string, embed?:Function, brainDb?:object, nowIso?:string}} args
 * @returns {Promise<{ok:boolean, code?:string, register?:string, features?:string, embed_model?:string|null,
 *   pairs?:number, pairwise_acc_cv?:number|null, heldout_baseline?:object, id?:string|null}>}
 */
async function trainScorer({ register, embed, brainDb, nowIso } = {}) {
  const reg = normalizeRegister(register);
  const db = brainDb || openDb();

  const pairs = db ? loadTrainPairs(db, reg) : [];
  if (pairs.length < MIN_TRAIN_PAIRS) return { ok: false, code: 'too_few_pairs', pairs: pairs.length };

  const labels = [];
  const texts = [];
  for (const pair of pairs) {
    texts.push(pair.original, pair.neutral);
    labels.push(1, 0);
  }
  const heldoutTexts = db ? loadHeldoutOriginals(db, reg) : [];

  const seam = embed === undefined ? defaultEmbed : embed;
  const embedded = await tryEmbed(seam, [...texts, ...heldoutTexts]);
  let features;
  let embedModel = null;
  let tfidf = null;
  let heldoutVectors;
  if (embedded) {
    features = embedded.vectors.slice(0, texts.length).map((vector) => Float64Array.from(vector));
    heldoutVectors = embedded.vectors.slice(texts.length).map((vector) => Float64Array.from(vector));
    embedModel = embedded.model;
  } else {
    // The TF-IDF fallback -- lowercase unigrams + bigrams, 4,000 most frequent terms,
    // L2-normalized. The vocabulary and idf ride on the row so scoring never needs an embedder.
    tfidf = buildTfidfModel(texts);
    const index = indexOfVocab(tfidf.vocab);
    features = texts.map((text) => tfidfVector(text, tfidf, index));
    heldoutVectors = heldoutTexts.map((text) => tfidfVector(text, tfidf, index));
  }
  const featureKind = embedded ? 'embedding' : 'tfidf';

  const allIndices = features.map((_, i) => i);
  const model = trainLogistic(features, labels, allIndices);
  const weights = Array.from(model.weights);

  const baseline = heldoutBaseline(model.weights, model.bias, heldoutVectors);
  const accuracy = pairwiseCvAccuracy(features, labels, pairs.length);

  const trainedAt = typeof nowIso === 'string' && nowIso ? nowIso : new Date().toISOString();
  const metadata = {
    register: reg,
    features: featureKind,
    embed_model: embedModel,
    weights,
    bias: model.bias,
    trained_on: { pairs: pairs.length },
    heldout_baseline: baseline,
    pairwise_acc_cv: accuracy,
    version: SCORER_VERSION,
    trained_at: trainedAt,
  };
  if (tfidf) {
    metadata.vocab = tfidf.vocab;
    metadata.idf = tfidf.idf;
  }

  let id = null;
  if (db) {
    replaceScorerRow(db, reg);
    const stored = await writeMemoryRow({
      source: SCORER_SOURCE,
      direction: 'outbound',
      memory_type: SCORER_TYPE,
      content: scorerSummary(featureKind, pairs.length, accuracy),
      timestamp: trainedAt,
      source_id: scorerSourceId(reg),
      metadata: JSON.stringify(metadata),
    });
    id = stored.id;
  }

  return {
    ok: true,
    register: reg,
    features: featureKind,
    embed_model: embedModel,
    pairs: pairs.length,
    pairwise_acc_cv: accuracy,
    heldout_baseline: baseline,
    id,
  };
}

/** Deterministic row id: one scorer row per register, on every machine. */
function scorerSourceId(register) {
  return `writing-scorer:${register}`;
}

// --- score ------------------------------------------------------------------

/** Blank-line-separated blocks of >= 6 words. A shorter fragment is not a paragraph. */
function paragraphsOf(text) {
  const out = [];
  for (const block of String(text ?? '').split(PARAGRAPH_SPLIT_RE)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed.split(WHITESPACE_RE).filter(Boolean).length < MIN_PARAGRAPH_WORDS) continue;
    out.push(trimmed);
  }
  return out;
}

/** The stored weights as a numeric array, or null when the row is not a usable model. */
function usableWeights(metadata) {
  const weights = Array.isArray(metadata.weights) ? metadata.weights : null;
  if (!weights || !weights.length) return null;
  if (!weights.every((value) => Number.isFinite(Number(value)))) return null;
  const bias = Number(metadata.bias);
  if (!Number.isFinite(bias)) return null;
  return Float64Array.from(weights.map(Number));
}

/**
 * Score a draft against the register's stored scorer.
 *
 * @param {{text:string, register:string, embed?:Function, brainDb?:object}} args
 * @returns {Promise<{ok:boolean, code?:string, features?:string, doc_frac_human?:number,
 *   baseline_frac_human?:number, paragraphs?:Array<{index:number, score:number, below_baseline:boolean}>}>}
 */
async function scoreDraft({ text, register, embed, brainDb } = {}) {
  const reg = normalizeRegister(register);
  const db = brainDb || openDb();
  const row = loadScorerRow(db, reg);
  if (!row) return { ok: false, code: 'no_scorer' };

  const metadata = row.metadata;
  const weights = usableWeights(metadata);
  if (!weights) return { ok: false, code: 'no_scorer' };
  const bias = Number(metadata.bias);
  const featureKind = metadata.features === 'tfidf' ? 'tfidf' : 'embedding';

  const paragraphs = paragraphsOf(text);
  let vectors;
  if (featureKind === 'tfidf') {
    // A TF-IDF scorer needs no embedder at all -- the vocabulary and idf are on the row.
    const vocab = Array.isArray(metadata.vocab) ? metadata.vocab : [];
    const idf = Array.isArray(metadata.idf) ? metadata.idf : [];
    if (vocab.length !== weights.length || idf.length !== weights.length) return { ok: false, code: 'no_scorer' };
    const index = indexOfVocab(vocab);
    const model = { vocab, idf };
    vectors = paragraphs.map((paragraph) => tfidfVector(paragraph, model, index));
  } else {
    const seam = embed === undefined ? defaultEmbed : embed;
    const scored = await tryEmbed(seam, paragraphs);
    if (!scored) return { ok: false, code: 'embed_unavailable' };
    // "when both known": a stored model name and an active model name that disagree mean the weights
    // describe a different semantic space.
    const stored = typeof metadata.embed_model === 'string' && metadata.embed_model ? metadata.embed_model : null;
    if (stored && scored.model && stored !== scored.model) return { ok: false, code: 'embed_model_mismatch' };
    vectors = scored.vectors.map((vector) => Float64Array.from(vector));
    if (vectors.some((vector) => vector.length !== weights.length)) return { ok: false, code: 'embed_model_mismatch' };
  }

  const baseline = metadata.heldout_baseline && typeof metadata.heldout_baseline === 'object'
    ? metadata.heldout_baseline
    : {};
  const p10 = Number.isFinite(Number(baseline.p10)) ? Number(baseline.p10) : null;
  const baselineFrac = Number.isFinite(Number(baseline.frac_human)) ? Number(baseline.frac_human) : 0;

  const scored = vectors.map((vector, index) => {
    const value = logit(weights, bias, vector);
    return { index, score: value, below_baseline: p10 === null ? false : value < p10 };
  });
  const human = scored.filter((paragraph) => paragraph.score > 0).length;

  return {
    ok: true,
    features: featureKind,
    doc_frac_human: scored.length ? human / scored.length : 0,
    baseline_frac_human: baselineFrac,
    paragraphs: scored,
  };
}

// --- the check's own reading ------------------------------------------

// The check never waits longer than this for a register score.
const SCORER_TIMEOUT_MS = 3000;

/**
 * ONE bounded read of the register score, shaped exactly the way `memda_writing_check`
 * reports it -- `{ register_score, note }`. `register_score` is null on any failure (no row, no
 * embedder, wrong model, a hang), with one `register_score_unavailable` note naming the code; on
 * success it carries `{features, doc_frac_human, baseline_frac_human, low_paragraphs}` and, when the
 * draft reads below the owner's own baseline, one `register_below_baseline` note.
 *
 * Nothing here can throw or reject: a scorer that is missing, slow or broken is a note. It is also
 * never a violation and never flips `ok` -- the eval showed the score is gameable, so it is a warning.
 *
 * @param {{text:string, register:string, embed?:Function, timeoutMs?:number, brainDb?:object}} args
 * @returns {Promise<{register_score:object|null, note:{code:string, text:string}|null}>}
 */
async function registerScoreReport({ text, register, embed, timeoutMs, brainDb } = {}) {
  const deadline = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : SCORER_TIMEOUT_MS;
  const scored = await scoreWithTimeout({ text, register, embed, brainDb, timeoutMs: deadline });

  if (!scored || scored.ok !== true) {
    return {
      register_score: null,
      note: { code: 'register_score_unavailable', text: String((scored && scored.code) || 'scorer_error') },
    };
  }

  const low = scored.paragraphs
    .filter((paragraph) => paragraph.below_baseline)
    .map((paragraph) => paragraph.index);
  const registerScore = {
    features: scored.features,
    doc_frac_human: scored.doc_frac_human,
    baseline_frac_human: scored.baseline_frac_human,
    low_paragraphs: low,
  };
  // A warning, and only ever a warning. A draft that has no scorable paragraph says nothing.
  if (scored.paragraphs.length === 0 || scored.doc_frac_human >= scored.baseline_frac_human) {
    return { register_score: registerScore, note: null };
  }
  return {
    register_score: registerScore,
    note: {
      code: 'register_below_baseline',
      text: `${low.length} of ${scored.paragraphs.length} paragraphs read less like your own writing than `
        + 'your usual text; this is a warning, not a target',
    },
  };
}

/**
 * The same read, bounded: whoever loses the race is abandoned, and the timer never keeps the process
 * alive (it is unref'd and always cleared) so a scored draft cannot hold a test or a loop open.
 */
async function scoreWithTimeout({ text, register, embed, brainDb, timeoutMs }) {
  let timer = null;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, code: 'timeout' }), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const run = Promise.resolve()
    .then(() => scoreDraft({ text, register, embed, brainDb }))
    .catch((err) => ({ ok: false, code: 'scorer_error', detail: String(err && err.message ? err.message : err) }));
  try {
    return await Promise.race([run, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// --- rewrite material -----------------------------------------------------------

// A rewrite request names at most five paragraphs and at most three owner pairs for each.
const REWRITE_MAX_PARAGRAPHS = 5;
const REWRITE_MAX_LONGEST = 3;
const REWRITE_PAIR_K = 3;
// Only a BAND or fact violation makes the longest paragraphs the targets when the register score
// named none -- an ai_ism or a `dont` rule says nothing about which paragraph to rewrite.
const REWRITE_BAND_CODES = Object.freeze([
  'band_warm_low', 'band_colons_high', 'quote_from_private_source', 'over_fact_budget',
]);

/** Cosine similarity of two equal-length vectors; 0 when either side carries no direction. */
function cosine(a, b) {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let i = 0; i < n; i += 1) {
    dot += a[i] * b[i];
    left += a[i] * a[i];
    right += b[i] * b[i];
  }
  if (!left || !right) return 0;
  return dot / (Math.sqrt(left) * Math.sqrt(right));
}

/** Unigram-set Jaccard: the fallback ranking when no embedder answers. */
function tokenOverlap(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/**
 * The target paragraphs: the scorer's own low paragraphs, or -- only when a band/fact violation
 * fired and the score named none -- the longest paragraphs (a violation with no paragraph reading is
 * about the draft as a whole). At most REWRITE_MAX_PARAGRAPHS, in document order.
 */
function rewriteTargets({ paragraphs, lowParagraphs, violations }) {
  const targets = new Set();
  for (const index of Array.isArray(lowParagraphs) ? lowParagraphs : []) {
    if (Number.isInteger(index) && index >= 0 && index < paragraphs.length) targets.add(index);
  }
  const bandViolation = (Array.isArray(violations) ? violations : [])
    .some((violation) => violation && REWRITE_BAND_CODES.includes(violation.code));
  if (!targets.size && bandViolation) {
    paragraphs
      .map((paragraph, index) => ({ index, words: tokenize(paragraph).length }))
      .sort((a, b) => b.words - a.words || a.index - b.index)
      .slice(0, REWRITE_MAX_LONGEST)
      .forEach((entry) => targets.add(entry.index));
  }
  return [...targets].sort((a, b) => a - b).slice(0, REWRITE_MAX_PARAGRAPHS);
}

/**
 * The material a failed `memda_writing_check` hands back -- the owner's OWN neutral→original
 * pairs, ranked per target paragraph, plus the pack's own drafting instruction. This is what an agent
 * that never called the pack needs: a draft written with no pair to draw on reads unlike the owner,
 * so the already-ranked pairs are handed back to it directly.
 *
 * Ranking is cosine similarity over the scorer's own embedder; with no embedder it falls back to
 * unigram-set Jaccard, so the answer never depends on the embedder being up. Nothing is generated
 * here -- writing new text would be the gameable rewrite, not the owner's voice.
 *
 * `pairs` and `instruction` are INJECTED by the caller (`memory/writing-pack.js` reads them with
 * `writing-pairs.selectPackPairs` and owns the instruction): writing-pairs.js already requires this
 * module for the weekly job, so reading the pair store from here would close a dependency cycle
 * (lint/dependency-rules.json), not just a lazy-require nuisance.
 *
 * @param {{text:string, register:string, surface?:string, lowParagraphs?:number[],
 *   violations?:Array<object>, pairs?:Array<{neutral?:string, original?:string}>, instruction?:string,
 *   k?:number, embed?:Function}} args
 * @returns {Promise<{instruction:string, paragraphs:Array<{index:number, text:string,
 *   pairs:Array<{neutral:string, original:string}>}>}|null>} null on every failure path (the
 *   check's own answer never depends on this read succeeding).
 */
async function rewriteMaterial({
  text, register, surface, lowParagraphs, violations, pairs, instruction, k = REWRITE_PAIR_K, embed,
} = {}) {
  try {
    normalizeRegister(register);
    const paragraphs = paragraphsOf(text);
    if (!paragraphs.length) return null;
    const targets = rewriteTargets({ paragraphs, lowParagraphs, violations });
    if (!targets.length) return null;

    const candidates = (Array.isArray(pairs) ? pairs : [])
      .filter((pair) => pair && (pair.neutral || pair.original));
    if (!candidates.length) return null;

    const limit = Number.isFinite(Number(k)) && Number(k) > 0 ? Math.floor(Number(k)) : REWRITE_PAIR_K;
    const drafts = targets.map((index) => paragraphs[index]);
    const pool = candidates.map((pair) => String(pair.neutral ?? pair.original ?? ''));
    const seam = embed === undefined ? defaultEmbed : embed;
    const embedded = await tryEmbed(seam, [...drafts, ...pool]);
    const scores = embedded
      ? drafts.map((_, row) => pool.map((__, col) => cosine(embedded.vectors[row], embedded.vectors[drafts.length + col])))
      : drafts.map((draft) => pool.map((candidate) => tokenOverlap(draft, candidate)));

    const used = new Set();
    const out = [];
    targets.forEach((index, row) => {
      const ranked = scores[row]
        .map((score, position) => ({ score, position }))
        .sort((a, b) => b.score - a.score || a.position - b.position);
      const chosen = [];
      for (const entry of ranked) {
        if (chosen.length >= limit) break;
        if (used.has(entry.position)) continue;
        used.add(entry.position);
        chosen.push(candidates[entry.position]);
      }
      if (!chosen.length) return;
      out.push({
        index,
        text: paragraphs[index],
        pairs: chosen.map((pair) => ({ neutral: String(pair.neutral ?? ''), original: String(pair.original ?? '') })),
      });
    });
    if (!out.length) return null;

    // The instruction is the pack's own text (injected), never a second copy written here.
    return { instruction: typeof instruction === 'string' ? instruction : '', paragraphs: out };
  } catch {
    // REPORT: this material is an addition to the check's verdict, never a precondition for it, so a
    // broken pair store, a bad register or a throwing embedder simply returns null.
    return null;
  }
}

module.exports = {
  REGISTERS,
  MESSAGE_REGISTER,
  SCORER_SOURCE,
  SCORER_TYPE,
  SCORER_VERSION,
  MIN_TRAIN_PAIRS,
  TFIDF_VOCAB_SIZE,
  CV_FOLDS,
  MIN_PARAGRAPH_WORDS,
  scorerSourceId,
  SCORER_TIMEOUT_MS,
  registerScoreReport,
  defaultEmbed,
  loadTrainPairs,
  loadScorerRow,
  paragraphsOf,
  trainScorer,
  scoreDraft,
  rewriteMaterial,
  REWRITE_MAX_PARAGRAPHS,
  REWRITE_PAIR_K,
};
