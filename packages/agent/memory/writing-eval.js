'use strict';

// The harness lives under memory/ so it ships in the public runtime payload: memory/writing-profile.js
// runs it to gate a profile. packages/agent/bin/writing-eval.js is the thin CLI over this module.

// The writing-eval harness — the gate every voice artifact must pass.
//
//   node packages/agent/bin/writing-eval.js --register message|document [--n <count>] [--k 16] [--seed 1]
//        [--pairs-file <json>] [--db <brain.db path>] [--with-profile <profile.txt>]
//        [--model <name>] [--json]
//
// It measures how close an LLM rewrite of a NEUTRAL sentence lands to the owner's OWN held-out
// sentence, in chrF (packages/agent/lib/chrf.js, sacrebleu parity). Conditions on all n items of the split
// (`--n` caps, which only the tests use):
//
//   N        the neutral text as-is
//   P        an LLM rewrite of each neutral given k train pairs
//   P+profile  the same rewrite with the profile text in the prompt (only with --with-profile)
//
// The verdict is a PAIRED bootstrap of P-N (or profile-P) over 5,000 seeded resamples: mean, 95%
// percentile CI and wins. `gate:'pass'` iff the gated delta's ci95 lower bound is > 0. The process
// exits 0 for every eval verdict ('pass' | 'fail' | 'insufficient'); only a usage error exits 2.
//
// Pairs come from --pairs-file or from the brain (`source='memda-writing' AND
// memory_type='writing_pair'`). The brain is opened READ-ONLY, at --db or the default path the other
// packages/agent/bin CLIs resolve (lib/brain-owner-env.js `defaultBrainDbPath`), through this process's own
// connection so runEval stays re-entrant and never adopts a writer handle.
//
// LLM calls go through packages/agent/llm/model-roles.js `completeForRole` (task 'writing-eval'), which owns
// "which model does this call use" — this file declares no model id (tools/lint-model-roles.js).
// The CLI path (main) opens the brain the normal way BEFORE wiring that seam: the role resolver and
// its provider clients read provider rows/credentials from the brain, so a default client built
// without it fails with "Could not resolve authentication method". runEval itself stays free of that
// coupling — it takes an injected `complete(messages, { maxTokens })`, which is what the pure tests use.
//
// The metric is distance to the held-out originals. Nothing in this file may become an
// optimization target for the register scorer — there is no scorer here by design.
//
// generation noise is MEASURED, not assumed away. Each rewriting arm is run `samples` times (default
// 3) and an item's score is the mean of its samples, so the result carries `variance`
// (between/within-item, `noise_share`), a numbers-only per-item record (`items[]`) and, on every
// delta, the smallest effect the run could detect (`mde`) and a `verdict` of pass / fail /
// underpowered. `gate` is untouched (still the raw 95% lower bound > 0 on the gated delta) so the
// profile learner and the daily rules job read exactly what they read before.
// `axes.wording` is the same chrF deltas under the axis name it gives them; `axes.voice` is
// phase 2's blind pairwise judge (memory/writing-eval-judge.js), reported `{ judge: 'off' }` on
// `judge: false` and nowhere else.
//
// Three measured defects are fixed here and in the judge.
//   `n` defaults to ALL items of the split (`DEFAULT_N = 50` is gone), the result reports
//        `available` (items in the split before any cap) beside `n` (items scored), and an integer
//        `n` still caps, which is what the tests use.
//   Every delta adds `n_required` (the algebraic inverse of `mdeOf`, `nRequired` below) and
//        `short_by`, so a run says how many items its own variance needs instead of just "underpowered".
//   `split` scores either the held-out items (default, today's behaviour) or the validation items —
//        the TRAIN pairs beyond the k the rewriter was shown and beyond the last JUDGE_REFS, which are
//        reserved as the voice judge's references, so a serve gate can never select on
//        the held-out population the reported eval uses and the judge still has references that are
//        neither shown nor judged. Held-out is never touched on that split.
// The judge's own reference-gain control, cues and same-model report are computed in
// memory/writing-eval-judge.js; this file only supplies the items and the two seam model ids.

const fs = require('node:fs');
const path = require('node:path');

const { sentenceChrf } = require('../lib/chrf');
const { defaultBrainDbPath } = require('../lib/brain-owner-env');
const {
  PAIR_SURFACES, registerOfPairSurface, rowFamily,
} = require('../lib/exemplar-text');
const { pairSurfacesOf, selectRowsById } = require('./owner-rows');
// The pack's ONE pair order and its whole-pair character cap, in a cycle-free module this
// file CAN require (`writing-eval.js -> writing-pairs.js -> writing-profile.js -> writing-eval.js` is
// a require cycle, so the pair store itself can never be imported here).
const { PACK_K, orderPairs, withinPairsBudget } = require('./writing-pair-order');
// The ONE rule-line renderer, moved out of writing-pack.js, plus the pack's own
// render cap — so the eval's P+rules arm IS the pack's render, not a second copy of it.
const { DEFAULT_BUDGET, RULES_HEADER, renderedWritingRules } = require('./writing-rules-render');
// Phase 2: the blind pairwise voice judge (a LEAF module) and the ONE acceptance rule (another
// leaf). Both edges are acyclic: neither module requires anything from memory/, so this file can read
// the rule directly even though memory/writing-profile.js requires THIS file at its own eval-gate call
// site.
const {
  JUDGE_REFS, JUDGE_BATCH, SEED_JUDGE_REFS, SEED_JUDGE_ORDER, JUDGE_CONTROL_INSTRUCTION,
  runVoiceJudge, selectJudgeRefs,
} = require('./writing-eval-judge');
const { acceptSupport } = require('./accept-support');

// ---------------------------------------------------------------- constants

const WRITING_SOURCE = 'memda-writing';
const WRITING_PAIR_TYPE = 'writing_pair';
const REGISTERS = ['message', 'document'];
// "Which model does this call use" is owned by packages/agent/llm/model-roles.js — this file declares no
// model id at all (tools/lint-model-roles.js). The `task: 'writing-eval'` literal at the
// completeForRole call site is a TASK_ROLE key there, so the linter keeps validating it.

// There is no DEFAULT_N — an omitted `n` scores every item of the split (the held-out count, or
// the train-beyond-k-and-JUDGE_REFS count on `split:'validation'`). An integer `n` still caps, which
// the tests use.
// `k` is the PACK's pair count and the eval's rule block is the PACK's render — both
// read from the cycle-free modules required above (`writing-pair-order.js`, `writing-rules-render.js`),
// which the pack and the pair store use too. This file keeps no copy of the order, the whole-pair
// character walk or the rule renderer.
//
// RULE ROOM: the pack renders its rules into `cap - size - 2` — the room left after its exemplars —
// which the eval cannot reproduce, so the eval renders against the pack's FULL cap (`DEFAULT_BUDGET`).

const DEFAULT_SEED = 1;
const DEFAULT_MAX_TOKENS = 4000;
const SPLITS = ['heldout', 'validation'];

// An item's score is the MEAN of
// `samples` independent rewrites, so the generation noise an identical-config arm shows is measured
// instead of being folded into one interval. `mde` is the effect the run has
// 80% power to detect (Miller: (z_{0.975} + z_{0.80}) · sd / √n = 2.80 · sd / √n), and a delta
// whose CI contains 0 while requiring more than `MDE_UNDERPOWERED` chrF points is `underpowered`, not
// a "no effect". 2.0 is the identical-config arm's own spread in the larger runs.
const DEFAULT_SAMPLES = 3;
const MDE_Z = 1.96 + 0.84;        // 80% power at α=0.05
const MDE_UNDERPOWERED = 2.0;     // chrF points

const BATCH_SIZE = 25;             // Sentences per LLM call
const BOOTSTRAP_RESAMPLES = 5000;  // Paired bootstrap resamples
const HELDOUT_SHARE = 0.25;        // PAIR_TARGET/HELDOUT_SHARE: 25% of a --pairs-file is held out
const MIN_HELDOUT = 10;            // below this the harness refuses to judge (gate:'insufficient')
const BATCH_ATTEMPTS = 2;          // one retry per batch, then those items are failed+excluded

// Seed streams: distinct, so the held-out split assignment, the train-pair shuffle and each bootstrap
// never share a sequence. Fixed offsets keep a given --seed reproducible forever.
const SEED_SPLIT = 0x9e3779b9;
const SEED_SHUFFLE = 0x85ebca6b;
const SEED_BOOTSTRAP = 0xc2b2ae35;
const SEED_PROFILE_BOOTSTRAP = 0x27d4eb2f;

// The drafting instruction, kept verbatim.
const PAIRS_INSTRUCTION = "Each example pair shows a neutral sentence and how this person actually wrote it. "
  + "Study how the person's originals differ from the neutral versions (word choice, word order, sentence "
  + 'shape, punctuation, register). Then, for each numbered neutral input, write what this same person would '
  + 'have written. Keep every fact (names, numbers) and the meaning. Return ONLY a JSON array of strings, '
  + 'same order, same count.';

// ---------------------------------------------------------------- deterministic randomness

/** mulberry32 — small, fast, seeded PRNG (32-bit state, uniform in [0,1)). */
function mulberry32(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates with a seeded PRNG; never mutates the input. */
function seededShuffle(items, rand) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const swap = out[i];
    out[i] = out[j];
    out[j] = swap;
  }
  return out;
}

// ---------------------------------------------------------------- prompt assembly

/** Collapse whitespace so one pair/input can never break the prompt's line grammar. */
function oneLine(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

const INPUTS_MARKER = 'Inputs:';

/** The prompt: [profile] + instruction + the k `neutral:`/`original:` pairs + the inputs. */
function buildPrompt({ trainPairs, inputs, profile }) {
  const lines = [];
  if (profile) {
    lines.push("The person's own description of how they write:");
    // The profile is carried VERBATIM. It is either the free string the caller handed in
    // (`--with-profile`) or the PACK's own rule block — `### Rules` and one line per rule — and the
    // prompt must hold what the drafting agent is served, not a re-wrapped version of it. (The pairs
    // and the inputs stay one-per-field: they are the eval's own grammar, not the pack's block.)
    lines.push(String(profile).trim());
    lines.push('');
  }
  lines.push(PAIRS_INSTRUCTION, '');
  trainPairs.forEach((pair, index) => {
    lines.push(`${index + 1}.`);
    lines.push(`neutral: ${oneLine(pair.neutral)}`);
    lines.push(`original: ${oneLine(pair.original)}`);
    lines.push('');
  });
  lines.push(INPUTS_MARKER);
  inputs.forEach((input, index) => {
    lines.push(`${index + 1}. ${oneLine(input)}`);
  });
  return lines.join('\n');
}

/** Parse a reply into a string array, or null when it is not exactly that (fenced JSON allowed). */
function parseStringArray(content) {
  if (typeof content !== 'string') return null;
  let text = content.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fenced) text = fenced[1].trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null; // expected: a non-JSON reply is a failed batch, retried once by the caller
  }
  if (!Array.isArray(parsed)) return null;
  if (!parsed.every((entry) => typeof entry === 'string')) return null;
  return parsed;
}

// ---------------------------------------------------------------- pairs

function parseMetadata(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // expected: an unparseable metadata blob is not a pair we can trust
  }
}

function normalisePair(raw, fallbackSplit) {
  if (!raw || typeof raw !== 'object') return null;
  const original = typeof raw.original === 'string' ? raw.original : '';
  const neutral = typeof raw.neutral === 'string' ? raw.neutral : '';
  if (!original.trim() || !neutral.trim()) return null;
  const split = raw.split === 'train' || raw.split === 'heldout' ? raw.split : fallbackSplit;
  return { original, neutral, split };
}

/** --pairs-file: a JSON array of {original, neutral, split?}; missing splits get a seeded 25% split. */
function loadPairsFromFile(filePath, seed) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`${filePath}: expected a JSON array of {original, neutral, split?}`);
  const rand = mulberry32(seed ^ SEED_SPLIT);
  const order = seededShuffle(parsed.map((_, index) => index), rand);
  const heldoutCount = Math.floor(parsed.length * HELDOUT_SHARE);
  const assigned = new Map(order.map((index, position) => [index, position < heldoutCount ? 'heldout' : 'train']));
  return parsed
    .map((raw, index) => normalisePair(raw, assigned.get(index) || 'train'))
    .filter(Boolean);
}

/**
 * One stored pair in the shape `orderPairs` sorts — the pack's own ordering keys
 * (`origin`, the source row's `family` through the ONE resolver, `fp_rank`, `timestamp`) beside the
 * text the rewriter is shown. Nothing here is model-visible: `buildPrompt` reads only
 * `neutral`/`original`.
 */
function packPairShape(entry, sourceRows) {
  const sourceRow = entry.meta && entry.meta.source_memory_id
    ? sourceRows.get(String(entry.meta.source_memory_id))
    : null;
  return {
    ...entry.pair,
    id: String(entry.row.id),
    origin: typeof entry.meta.origin === 'string' && entry.meta.origin ? entry.meta.origin : 'synthetic',
    family: rowFamily(sourceRow || {}),
    fp_rank: entry.meta.fp_rank,
    timestamp: String(entry.row.timestamp ?? ''),
  };
}

/**
 * The brain's writing_pair rows for one register, split and revocation honoured. With a
 * `surface` given, only the pairs whose ONE surface definition (`lib/exemplar-text.js pairSurfaceOf`)
 * equals it are kept — a legacy row (no `metadata.surface`) resolves through its source row exactly as
 * the build wrote it; a row whose source row is gone resolves to null and is never scored as a surface.
 */
function loadPairsFromBrain(db, register, surface = null) {
  const rows = db.prepare(
    'SELECT id, content, timestamp, metadata FROM memories WHERE source = ? AND memory_type = ?',
  ).all(WRITING_SOURCE, WRITING_PAIR_TYPE);
  const candidates = [];
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (!meta) continue;
    if (meta.register !== register) continue;
    if (meta.revoked_at != null) continue;
    if (meta.split !== 'train' && meta.split !== 'heldout') continue;
    const pair = normalisePair({ original: row.content, neutral: meta.neutral, split: meta.split });
    if (!pair) continue;
    candidates.push({ row, meta, pair });
  }
  // The pack orders a pair by its source row's channel family, so the source rows are read once
  // here (`owner-rows.js selectRowsById`) exactly as the pack's own read does.
  const sourceRows = selectRowsById(db, candidates.map((entry) => entry.meta.source_memory_id));
  if (!surface) return candidates.map((entry) => packPairShape(entry, sourceRows));

  // The ONE resolver decides which pairs need their source row read (owner-rows.js pairSurfacesOf).
  const surfaces = pairSurfacesOf(db, candidates.map((entry) => entry.meta));
  return candidates
    .filter((entry, index) => surfaces[index] === surface)
    .map((entry) => packPairShape(entry, sourceRows));
}

// ---------------------------------------------------------------- LLM rewrite

/**
 * Normalise one completion. The `complete` seam returns a string, or the object
 * `packages/agent/llm/model-roles.js` `completeForRole` resolves (`{ content, model, ... }`), so the
 * resolved model id — chosen by the role resolver, never here — can be reported.
 */
function normalizeCompletion(result) {
  if (typeof result === 'string') return { content: result, model: null };
  if (result && typeof result === 'object') {
    return {
      content: typeof result.content === 'string' ? result.content : '',
      model: typeof result.model === 'string' && result.model ? result.model : null,
    };
  }
  return { content: '', model: null };
}

/** One batch: prompt, call, and (on a bad reply) exactly one retry. */
async function rewriteBatch({ complete, maxTokens, trainPairs, inputs, profile }) {
  const messages = [{ role: 'user', content: buildPrompt({ trainPairs, inputs, profile }) }];
  let resolvedModel = null;
  for (let attempt = 0; attempt < BATCH_ATTEMPTS; attempt += 1) {
    const normalized = normalizeCompletion(await complete(messages, { maxTokens }));
    resolvedModel = normalized.model || resolvedModel;
    const parsed = parseStringArray(normalized.content);
    if (parsed && parsed.length === inputs.length) return { values: parsed, model: resolvedModel };
  }
  return { values: null, model: resolvedModel };
}

/** Rewrite every held-out neutral, batched ≤25 per call. Unusable batches come back as null. */
async function rewriteAll({ complete, maxTokens, trainPairs, items, profile }) {
  const out = new Array(items.length).fill(null);
  let model = null;
  const batches = [];
  for (let start = 0; start < items.length; start += BATCH_SIZE) {
    batches.push({ start, inputs: items.slice(start, start + BATCH_SIZE).map((item) => item.neutral) });
  }
  for (const batch of batches) {
    const rewritten = await rewriteBatch({ complete, maxTokens, trainPairs, inputs: batch.inputs, profile });
    model = model || rewritten.model;
    if (rewritten.values) rewritten.values.forEach((text, offset) => { out[batch.start + offset] = text; });
  }
  return { values: out, model };
}

// ---------------------------------------------------------------- metrics

/** Digit sequences of a string, as a sorted list. */
function digitSequences(text) {
  return (String(text == null ? '' : text).match(/\d+/g) || []).sort();
}

/** True when the candidate kept exactly the reference's numbers (same multiset). */
function numbersKept(candidate, reference) {
  const left = digitSequences(candidate);
  const right = digitSequences(reference);
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function mean(values) {
  if (!values.length) return 0;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

/** Sample variance (n-1 denominator); 0 for fewer than two values. The one variance estimator. */
function sampleVariance(values) {
  const n = values.length;
  if (n < 2) return 0;
  const centre = mean(values);
  let sum = 0;
  for (const value of values) sum += (value - centre) ** 2;
  return sum / (n - 1);
}

function percentile(sorted, p) {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)));
  return sorted[index];
}

/**
 * Paired bootstrap of per-item deltas: observed mean, 95% percentile CI and wins.
 * @param {number[]} deltas per-item (condition - baseline) chrF differences
 * @param {{resamples?: number, seed?: number}} [options]
 */
function pairedBootstrap(deltas, options = {}) {
  const resamples = options.resamples || BOOTSTRAP_RESAMPLES;
  const rand = mulberry32((options.seed || DEFAULT_SEED) >>> 0);
  if (!deltas.length) return { mean: 0, ci95: [0, 0], wins: 0 };
  const means = new Array(resamples);
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < deltas.length; i += 1) sum += deltas[Math.floor(rand() * deltas.length)];
    means[r] = sum / deltas.length;
  }
  means.sort((a, b) => a - b);
  return {
    mean: mean(deltas),
    ci95: [percentile(means, 0.025), percentile(means, 0.975)],
    wins: deltas.filter((delta) => delta > 0).length,
  };
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------- brain open

/** This process's own read-only connection at one path (never a shared writer handle). */
function openReadonlyDb(dbPath) {
  const Database = require('better-sqlite3');
  const handle = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 100 });
  handle.pragma('query_only = ON');
  return handle;
}

// ---------------------------------------------------------------- runEval

/**
 * The verdict's length story, computed from the strings this run actually scored — never
 * from a stored probe. A ratio is `mean length / owner's ORIGINAL length` over the same items, so the
 * numbers are comparable to the measured neutral 1.17 / rewritten 1.06; `n` says how many items they
 * cover. The profile ratio appears only when a profile arm ran ("per condition where a rewrite
 * exists"), and an item with an empty original is skipped. Split out of `runEval`.
 *
 * @param {{items:object[], scored:number[], neutral:string[], pairsSamples:string[][],
 *   profileSamples:string[][]|null}} args
 * @returns {{neutral_over_original_p50:number|null, rewrite_over_original_p50:number|null,
 *   profile_over_original_p50?:number|null, n:number}}
 */
function lengthStats({ items, scored, neutral, pairsSamples, profileSamples }) {
  const ratioP50 = (values) => {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    return round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5))]);
  };
  const measured = scored
    .map((index) => ({
      original: String(items[index].original ?? '').length,
      neutral: String(neutral[index] ?? '').length,
      rewrite: mean(pairsSamples.map((values) => String(values[index] ?? '').length)),
      // "per condition where a rewrite exists": the profile arm only exists with a profile.
      profile: profileSamples ? mean(profileSamples.map((values) => String(values[index] ?? '').length)) : null,
    }))
    .filter((entry) => entry.original > 0);
  return {
    neutral_over_original_p50: ratioP50(measured.map((entry) => entry.neutral / entry.original)),
    rewrite_over_original_p50: ratioP50(measured.map((entry) => entry.rewrite / entry.original)),
    ...(profileSamples
      ? { profile_over_original_p50: ratioP50(measured.map((entry) => entry.profile / entry.original)) }
      : {}),
    n: measured.length,
  };
}

/**
 * `runEval`'s option parsing and validation, split out so the harness body stays
 * inside its size budget (splitting a function is the size linter's own remedy). Every caller-facing
 * refusal is raised here, before any model call, and the returned object is what the body reads.
 *
 * @param {object} opts  runEval's options
 * @returns {{surface:string|null, register:string, n:number|null, splitMode:'heldout'|'validation',
 *   k:number, seed:number, samples:number, maxTokens:number, profile:string|null, judge:boolean,
 *   judgeRetest:boolean, judgeComplete:Function|null, complete:Function}}
 */
function resolveEvalOptions(opts) {
  // A PAIR surface is the finer filter. With `opts.surface` the register is derived from it and
  // only that surface's pairs are scored (the verdict carries `surface`); with `register` alone the
  // call behaves exactly as before, which is what the profile learner and the CLI rely on.
  const surface = typeof opts.surface === 'string' && opts.surface ? opts.surface : null;
  let register = opts.register;
  if (surface) {
    if (!PAIR_SURFACES.includes(surface)) throw new Error(`--surface must be one of ${PAIR_SURFACES.join('|')}`);
    register = registerOfPairSurface(surface);
  } else if (!REGISTERS.includes(register)) {
    throw new Error(`--register must be one of ${REGISTERS.join('|')}`);
  }
  // `n` omitted means ALL items of the split; an integer is a cap (tests use it). null is the
  // "no cap" sentinel, so `n: 0` still means "score nothing" exactly as it did.
  const n = Number.isInteger(opts.n) ? opts.n : null;
  // 'heldout' is today's population; 'validation' scores the train pairs beyond the k shown.
  const splitMode = opts.split === 'validation' ? 'validation' : 'heldout';
  // `k` is the PACK's count unless a caller overrides it (the tests do).
  const k = Number.isInteger(opts.k) ? opts.k : PACK_K;
  const seed = Number.isInteger(opts.seed) ? opts.seed : DEFAULT_SEED;
  const samples = opts.samples === undefined ? DEFAULT_SAMPLES : opts.samples;
  if (!Number.isInteger(samples) || samples < 1) {
    throw new TypeError('runEval samples must be an integer >= 1');
  }
  const maxTokens = Number.isInteger(opts.maxTokens) ? opts.maxTokens : DEFAULT_MAX_TOKENS;
  // `profile` is still a free string (the CLI's `--with-profile`), and `profileRules` is
  // the note-view form the rules job holds. A caller that passes notes gets the PACK's rule block —
  // the pack's own renderer (`writing-rules-render.js renderedWritingRules`) at the pack's full render
  // cap, under the pack's own `### Rules` header — so the eval measures what the drafting agent is
  // actually served.
  const profileRules = Array.isArray(opts.profileRules) ? opts.profileRules : null;
  let profile = typeof opts.profile === 'string' && opts.profile.trim() ? opts.profile : null;
  if (!profile && profileRules) {
    const lines = renderedWritingRules(profileRules, { budget: DEFAULT_BUDGET });
    if (lines.length) profile = [RULES_HEADER, ...lines].join('\n');
  }
  // Phase 2: the blind pairwise voice judge is ON by default and reads the ONE acceptance
  // rule from memory/accept-support.js itself (required at the head of this file), so there is no rule
  // to hand in and no hidden default. `judge: false` is the ONLY way the voice axis is `'off'`,
  // and it means exactly "no judge call". The judge's own LLM call goes through `judgeComplete`
  // (default: completeForRole, task 'writing-eval-judge').
  const judge = opts.judge === undefined ? true : opts.judge !== false;
  const judgeRetest = opts.judgeRetest === true;
  const judgeComplete = typeof opts.judgeComplete === 'function' ? opts.judgeComplete : null;
  const complete = opts.complete;
  if (typeof complete !== 'function') {
    throw new TypeError('runEval requires a complete(messages, { maxTokens }) function — the CLI wires completeForRole');
  }
  return {
    surface, register, n, splitMode, k, seed, samples, maxTokens, profile, judge, judgeRetest, judgeComplete, complete,
  };
}

/**
 * The refusal verdict. Both refusals make no model call, so no length was measured and no
 * judge ran — the two axes carry their "nothing here" shape rather than disappearing, so a reader never
 * has to guess. The reason names which population was too small.
 */
function insufficientVerdict({ register, surface, available, splitMode, k, seed, source, train, heldout }) {
  return {
    register,
    ...(surface ? { surface } : {}),
    n: 0,
    available,
    split: splitMode,
    k,
    seed,
    model: null,
    task: 'writing-eval',
    source,
    train_pairs: train.length,
    heldout_pairs: heldout.length,
    lengths: { neutral_over_original_p50: null, rewrite_over_original_p50: null, n: 0 },
    voice_gates: false,
    gate: 'insufficient',
    reason: splitMode === 'validation'
      ? 'too_few_validation'
      : train.length < k
        ? `${train.length} train pairs < k=${k}`
        : `${heldout.length} held-out pairs < ${MIN_HELDOUT}`,
  };
}

/**
 * Run each rewriting arm `samples` INDEPENDENT times over the same items. The neutral text is not
 * rewritten, so it keeps one score per item; the profile arm runs only when a profile was given.
 *
 * @returns {Promise<{pairsSamples:string[][], profileSamples:string[][]|null, model:string|null}>}
 *   `model` is whatever the role resolver served (`completeForRole`'s own resolution); null when the
 *   seam returned a bare string. This file never names a model.
 */
async function runArms({ complete, maxTokens, trainPairs, items, profile, samples }) {
  const pairsSamples = [];
  let model = null;
  for (let sample = 0; sample < samples; sample += 1) {
    const run = await rewriteAll({ complete, maxTokens, trainPairs, items, profile: null });
    pairsSamples.push(run.values);
    model = model || run.model;
  }
  const profileSamples = profile ? [] : null;
  if (profile) {
    for (let sample = 0; sample < samples; sample += 1) {
      const run = await rewriteAll({ complete, maxTokens, trainPairs, items, profile });
      profileSamples.push(run.values);
      model = model || run.model;
    }
  }
  return { pairsSamples, profileSamples, model };
}

/**
 * Run one writing-eval comparison.
 *
 * @param {object} opts
 * @param {'message'|'document'} opts.register
 * @param {number} [opts.n]        items to score; omitted = ALL items of the split, an integer caps
 * @param {'heldout'|'validation'} [opts.split] which items to score (default 'heldout'). 'validation'
 *                                 scores the TRAIN pairs beyond the k shown AND beyond the last
 *                                 JUDGE_REFS, which are reserved as the voice judge's references, so
 *                                 the held-out population stays untouched
 * @param {number} [opts.k]        train pairs shown in the prompt (default 16)
 * @param {number} [opts.seed]     seed for split/shuffle/bootstrap (default 1)
 * @param {string} [opts.pairsFile] JSON pairs file (else the brain)
 * @param {string} [opts.db]       brain DB path (default: this machine's brain)
 * @param {object} [opts.brainDb]  an already-open read-only handle (tests/injection)
 * @param {number} [opts.samples]  independent rewrites per item per rewriting arm (default 3)
 * @param {string} [opts.profile]  profile text -> adds the P+profile condition
 * @param {Function} opts.complete   LLM seam: `async (messages, { maxTokens }) -> string |
 *                                   { content, model }`. The CLI wires it to `completeForRole`
 *                                   (task 'writing-eval'); tests inject a stub. No model id lives here.
 * @param {number} [opts.maxTokens]
 * @param {boolean} [opts.judge]    the blind pairwise voice judge (default true; `false` is the ONLY
 *                                  way the voice axis is `'off'`, and it means exactly "no judge call")
 * @param {Function} [opts.judgeComplete] the judge's own LLM seam: `async (messages, { maxTokens }) ->
 *                                  string | { content, model }` (default: completeForRole, task
 *                                  'writing-eval-judge'). Tests always inject a stub here.
 * @param {boolean} [opts.judgeRetest] judge the validity items twice and report
 *                                  `axes.voice.retest = { agree, of }` (reported, never gated)
 * @returns {Promise<object>} the JSON verdict
 */
async function runEval(opts = {}) {
  const {
    surface, register, n, splitMode, k, seed, samples, maxTokens, profile, judge, judgeRetest,
    judgeComplete, complete,
  } = resolveEvalOptions(opts);

  const { pairs, source } = collectPairs(opts, register, seed, surface);

  const train = pairs.filter((pair) => pair.split === 'train');
  const heldout = pairs.filter((pair) => pair.split === 'heldout');

  // The train pairs beyond the k shown are the validation population, EXCEPT the last
  // JUDGE_REFS, which are RESERVED as the voice judge's references — a reference must be a train
  // ORIGINAL that is neither shown nor judged, so without the reserve the judge always reports
  // `too_few_refs` (measured defect). The shuffle is the same one that picks the k shown below, so a
  // validation item is never a shown pair or a reference, and held-out is never read on this split.
  // ONE function decides the order (writing-pair-order.js `orderPairs`), and it is the pack's —
  // not a seed's. The seed still seeds the bootstrap and the per-item sample draws, but which pairs
  // the rewriter is shown is the pack's answer and does not move between runs.
  const orderedTrain = orderPairs(train, surface);
  const validation = orderedTrain.slice(k, Math.max(k, orderedTrain.length - JUDGE_REFS));
  const pool = splitMode === 'validation' ? validation : heldout;
  const available = pool.length;

  // 'heldout' keeps today's two refusals; 'validation' refuses when fewer than MIN_HELDOUT
  // train pairs remain beyond k AND the JUDGE_REFS reference reserve. Both make no model call.
  const insufficient = splitMode === 'validation'
    ? train.length - k - JUDGE_REFS < MIN_HELDOUT
    : (train.length < k || heldout.length < MIN_HELDOUT);
  if (insufficient) {
    return insufficientVerdict({ register, surface, available, splitMode, k, seed, source, train, heldout });
  }

  const items = (n === null ? pool : pool.slice(0, n))
    .map((pair) => ({ neutral: pair.neutral, original: pair.original }));
  // The pack's whole-pair character walk (`withinPairsBudget`) applies to the shown pairs exactly
  // as it does in the pack, so a run cannot show more pair text than a drafting agent would be served.
  const trainPairs = withinPairsBudget(orderedTrain.slice(0, k));

  const neutral = items.map((item) => item.neutral);
  // Each rewriting arm runs `samples` INDEPENDENT times and its per-item score is the mean of
  // those K samples (`runArms`); the neutral text is not rewritten, so it keeps one score per item
  // (below it is read through the same helper with a one-sample array).
  const { pairsSamples, profileSamples, model } = await runArms({
    complete, maxTokens, trainPairs, items, profile, samples,
  });

  // Pairing is unchanged — an item counts only when EVERY arm produced ALL K of its samples, so
  // every delta is computed over the same items.
  const scored = [];
  items.forEach((item, index) => {
    if (!pairsSamples.every((values) => values[index] != null)) return;
    if (profileSamples && !profileSamples.every((values) => values[index] != null)) return;
    scored.push(index);
  });
  const failedItems = items.length - scored.length;

  const conditions = {
    neutral: conditionMetrics([neutral], items, scored),
    pairs: conditionMetrics(pairsSamples, items, scored),
  };
  if (profileSamples) conditions.profile = conditionMetrics(profileSamples, items, scored);

  // One item's score in an arm: the mean of its K samples' chrF against the owner's original.
  const armMean = (sampleValues, index) => mean(
    sampleValues.map((values) => sentenceChrf(values[index], items[index].original)),
  );
  const pairsDeltas = scored.map((index) => armMean(pairsSamples, index) - armMean([neutral], index));
  const pairsRaw = pairedBootstrap(pairsDeltas, { seed: seed ^ SEED_BOOTSTRAP });
  const deltaPairsVsNeutral = roundedDelta(
    { ...pairsRaw, mde: mdeOf(pairsDeltas), n_required: nRequired(pairsDeltas) },
    items.length,
  );
  let gatedRaw = pairsRaw;
  let deltaProfileVsPairs = null;
  let profileSamplesVariance = null;
  if (profileSamples) {
    const profileDeltas = scored.map((index) => armMean(profileSamples, index) - armMean(pairsSamples, index));
    const raw = pairedBootstrap(profileDeltas, { seed: seed ^ SEED_PROFILE_BOOTSTRAP });
    deltaProfileVsPairs = roundedDelta(
      { ...raw, mde: mdeOf(profileDeltas), n_required: nRequired(profileDeltas) },
      items.length,
    );
    gatedRaw = raw;
    profileSamplesVariance = profileSamples;
  }

  // The two variance components of every rewriting arm, and the share of its K-sample mean that
  // is still noise. Reported always, so a run says whether more ITEMS or more SAMPLES would help.
  const variance = { pairs: varianceComponents(pairsSamples, items, scored) };
  if (profileSamplesVariance) variance.profile = varianceComponents(profileSamplesVariance, items, scored);

  // per-item numbers in held-out order — no text, no ids. A missing sample is `null`.
  const perItem = items.map((item, index) => {
    const chrf = {
      neutral: round(sentenceChrf(neutral[index], item.original)),
      pairs: pairsSamples.map((values) => (values[index] == null ? null : round(sentenceChrf(values[index], item.original)))),
    };
    if (profileSamples) {
      chrf.profile = profileSamples.map((values) => (values[index] == null ? null : round(sentenceChrf(values[index], item.original))));
    }
    return { chrf };
  });

  // Phase 2: the voice axis, validity FIRST. It is reported beside
  // the chrF wording axis and never fused with it, and it never gates: `gate` below is still
  // the chrF rule for now.
  const voice = await voiceAxis({
    judge, judgeComplete, retest: judgeRetest, seed,
    items, scored, train, trainPairs, pairsSamples, profileSamples, rewriterModel: model,
  });
  // The per-item judge labels ride on the same held-out order as the chrF numbers — labels only,
  // and only for the items the judge actually reached.
  if (voice.labels) {
    scored.forEach((index, position) => {
      const entry = {};
      if (voice.labels.validity) entry.validity = voice.labels.validity[position];
      if (voice.labels.profile_vs_pairs) entry.profile_vs_pairs = voice.labels.profile_vs_pairs[position];
      if (Object.keys(entry).length) perItem[index].judge = entry;
    });
  }

  // The length story, computed from the strings this run actually scored (see
  // `lengthStats` below) — never from a stored probe.
  const lengths = lengthStats({ items, scored, neutral, pairsSamples, profileSamples });
  // The voice axis only GATES when the judge is a DIFFERENT model from the rewriter.
  // `true` (same model) and `null` (a seam that named no model) are both "not independent evidence",
  // so neither gates; the axis is still reported, and every existing statistic (`runEval`'s deltas,
  // `pairedBootstrap`, `acceptSupport`) is untouched.
  const voiceGates = (voice.axis ? voice.axis.judge_same_model : null) === false;

  const result = {
    register,
    ...(surface ? { surface } : {}),
    n: items.length,
    // `available` is what the split held before the cap; `n` is what was scored.
    available,
    split: splitMode,
    k,
    seed,
    samples,
    model,
    task: 'writing-eval',
    failed_items: failedItems,
    // The two verdict-level facts this adds.
    lengths,
    voice_gates: voiceGates,
    conditions,
    variance,
    items: perItem,
    delta_pairs_vs_neutral: deltaPairsVsNeutral,
    ...(deltaProfileVsPairs ? { delta_profile_vs_pairs: deltaProfileVsPairs } : {}),
    // The axes are reported side by side and never fused. `wording` is chrF, unchanged
    // and still the reported meaning/wording measure; `voice` is phase 2's blind pairwise judge.
    axes: {
      wording: {
        pairs_vs_neutral: deltaPairsVsNeutral,
        ...(deltaProfileVsPairs ? { profile_vs_pairs: deltaProfileVsPairs } : {}),
      },
      voice: voice.axis,
    },
    // `gate` keeps its chrF meaning (the gated delta's raw 95% lower bound > 0): existing callers —
    // the profile learner and the rules job — read exactly what they read before.
    gate: scored.length > 0 && gatedRaw.ci95[0] > 0 ? 'pass' : 'fail',
  };
  return result;
}

/**
 * Phase 2: the voice axis for one run — the blind pairwise judge over the same held-out
 * items, validity first, then that judge's profile-vs-pairs comparison. The acceptance
 * rule is the ONE rule, required at the head of this file from memory/accept-support.js.
 *
 * @param {{judge:boolean, judgeComplete:Function|null, retest:boolean, seed:number, items:object[],
 *   scored:number[], train:object[], trainPairs:object[], pairsSamples:string[][],
 *   profileSamples:string[][]|null, rewriterModel?:string|null}} args
 * @returns {Promise<{axis:object, labels:{validity:Array|null, profile_vs_pairs:Array|null}|null}>}
 *   `axis` is `axes.voice`; `labels` are the per-item labels aligned with `scored` (`null` when
 *   no judge call was made, or when the judgment came back incomplete — nothing is labelled then).
 */
async function voiceAxis({
  judge, judgeComplete, retest, seed,
  items, scored, train, trainPairs, pairsSamples, profileSamples, rewriterModel = null,
}) {
  // `judge: false` is the only way the axis is off: no rule is ever "missing", so no seam can silently
  // turn the judge into a no-op.
  if (!judge) return { axis: { judge: 'off', reason: null }, labels: null };
  const complete = typeof judgeComplete === 'function' ? judgeComplete : defaultJudgeComplete();
  // References are this surface's TRAIN originals, minus the k the rewriter was shown, so a
  // rewrite that copies a phrase out of its own prompt is never rewarded; held-out originals never
  // appear. On `split:'validation'` the scored items ARE train pairs, so they are excluded too —
  // a reference that is also a judged item would leak the answer into the judge's own prompt. That is
  // why the validation split RESERVES the last JUDGE_REFS train pairs (runEval above): they are the
  // only candidates left once the k shown and the scored items are removed, so this pool is non-empty.
  const refs = selectJudgeRefs(
    train.map((pair) => pair.original),
    [...trainPairs.map((pair) => pair.original), ...items.map((item) => item.original)],
  );
  if (!refs) return { axis: { judge: 'judge_invalid', reason: 'too_few_refs' }, labels: null };
  // The same protocol on the same held-out items — x is the owner's ORIGINAL, y the neutral text,
  // so a judge that passes here is one that can tell the owner from the neutral.
  const validityItems = scored.map((index) => ({ x: items[index].original, y: items[index].neutral }));
  // The comparison is profile vs pairs, judged on sample 1 of each arm. Without a profile
  // arm (a plain register run) there is nothing to compare, so no key is reported.
  const comparisonItems = profileSamples
    ? scored.map((index) => ({ x: profileSamples[0][index], y: pairsSamples[0][index] }))
    : null;
  const { axis, labels } = await runVoiceJudge({
    refs, validityItems, comparisonItems, complete, accept: acceptSupport, seed, retest, rewriterModel,
  });
  return { axis, labels };
}

function collectPairs(opts, register, seed, surface = null) {
  if (opts.brainDb) return { pairs: loadPairsFromBrain(opts.brainDb, register, surface), source: 'brain' };
  if (opts.pairsFile) return { pairs: loadPairsFromFile(opts.pairsFile, seed), source: 'file' };
  const dbPath = path.resolve(opts.db || defaultBrainDbPath(process.env));
  const db = openReadonlyDb(dbPath);
  try {
    return { pairs: loadPairsFromBrain(db, register, surface), source: 'brain' };
  } finally {
    try { db.close(); } catch { /* expected: a close failure after a successful read must not mask the result */ }
  }
}

/**
 * One condition's numbers over the paired set: chrF is the mean over items × samples, and
 * numbers_kept is the share of the item × sample rewrites that kept the reference's numbers — the
 * same two numbers as before when there is one sample.
 */
function conditionMetrics(sampleValues, items, scored) {
  const scores = [];
  const kept = [];
  for (const index of scored) {
    for (const values of sampleValues) {
      scores.push(sentenceChrf(values[index], items[index].original));
      kept.push(numbersKept(values[index], items[index].original));
    }
  }
  return {
    chrf: round(mean(scores)),
    numbers_kept: round(kept.length ? kept.filter(Boolean).length / kept.length : 0),
  };
}

/** `between_item_var`, `within_item_var` and the noise share of the arm's K-sample mean. */
function varianceComponents(sampleValues, items, scored) {
  const k = sampleValues.length;
  const perItem = scored.map((index) => sampleValues.map((values) => sentenceChrf(values[index], items[index].original)));
  const between = sampleVariance(perItem.map((scores) => mean(scores)));
  const within = mean(perItem.map((scores) => sampleVariance(scores)));
  return {
    between_item_var: round(between),
    within_item_var: round(within),
    // A zero between-item variance leaves the share undefined; report 0 (there is nothing to be noisy
    // relative to) rather than Infinity/NaN.
    noise_share: round(between > 0 ? (within / k) / between : 0),
  };
}

/** (1.96 + 0.84) · sd(per-item delta) / √n — the effect this run has 80% power to detect. */
function mdeOf(deltas) {
  if (!deltas.length) return 0;
  return MDE_Z * Math.sqrt(sampleVariance(deltas)) / Math.sqrt(deltas.length);
}

/**
 * The algebraic inverse of `mdeOf` — the item count whose own spread would put `mde` at
 * `MDE_UNDERPOWERED`: ⌈(MDE_Z · sd / MDE_UNDERPOWERED)²⌉. `null` for fewer than two deltas, where the
 * sample variance (and so any required n) is undefined. No new threshold constant is introduced.
 */
function nRequired(deltas) {
  if (!Array.isArray(deltas) || deltas.length < 2) return null;
  return Math.ceil(((MDE_Z * Math.sqrt(sampleVariance(deltas))) / MDE_UNDERPOWERED) ** 2);
}

/** `pass`, `fail` or `underpowered`, read from the RAW delta so it agrees with `gate`. */
function deltaVerdict(delta) {
  if (delta.ci95[0] > 0) return 'pass';
  if (delta.ci95[1] < 0) return 'fail';
  return delta.mde > MDE_UNDERPOWERED ? 'underpowered' : 'fail';
}

/**
 * The reported delta. `mde` is the ONE field left unrounded: it is pinned to 2.80 · sd / √n within
 * 1e-9, which a 4-decimal report cannot satisfy. The report adds `n_required` (the raw integer from
 * `nRequired`, null when it is undefined) and `short_by`, how many more items than this run's `n` the
 * delta's own variance would need — 0 once the run is long enough.
 */
function roundedDelta(delta, n) {
  const required = Number.isInteger(delta.n_required) ? delta.n_required : null;
  return {
    mean: round(delta.mean),
    ci95: [round(delta.ci95[0]), round(delta.ci95[1])],
    wins: delta.wins,
    mde: delta.mde,
    verdict: deltaVerdict(delta),
    n_required: required,
    short_by: required == null ? null : Math.max(0, required - n),
  };
}

// ---------------------------------------------------------------- CLI

const VALUE_FLAGS = new Map([
  ['--register', 'register'],
  ['--surface', 'surface'],
  ['--n', 'n'],
  ['--k', 'k'],
  ['--seed', 'seed'],
  ['--pairs-file', 'pairsFile'],
  ['--db', 'db'],
  ['--with-profile', 'withProfile'],
  ['--model', 'model'],
]);
const INTEGER_FLAGS = new Set(['n', 'k', 'seed']);

const HELP = [
  'writing-eval — does an LLM rewrite of a neutral',
  'sentence land closer to the owner\'s held-out original than the neutral text itself?',
  '',
  'usage: node packages/agent/bin/writing-eval.js --register message|document [--surface chat|email|text|document]',
  '         [--n 50] [--k 16] [--seed 1] [--pairs-file <json>] [--db <brain.db path>]',
  '         [--with-profile <profile.txt>] [--model <name>] [--json] [--help]',
  '',
  '  --register <message|document>  which pair register to evaluate (required without --surface)',
  '  --surface <chat|email|text|document>',
  '                                 score ONLY that pair surface (its register is derived from it);',
  '                                 the verdict then carries a `surface` key. Without it, the whole',
  '                                 register is scored exactly as before',
  '  --n <count>                    items to score (default: every item of the split)',
  '  --k <count>                    train pairs shown in the prompt (default 16)',
  '  --seed <int>                   seed for the split, the train shuffle and the bootstrap (default 1)',
  '  --pairs-file <json>            JSON array of {original, neutral, split?}; without split, 25% is',
  '                                 held out from the seeded shuffle',
  '  --db <brain.db path>           brain DB to read pairs from (default: the resolved brain path).',
  '                                 Read-only; ignored when --pairs-file is given',
  '  --with-profile <profile.txt>   profile text added to the prompt (adds condition P+profile and',
  '                                 gates on profile-P instead of P-N)',
  '  --model <registry id>          pin the model: a model_registry id (or <provider_row_id>:<model_id>),',
  '                                 passed straight to completeForRole. Omit to let the role resolver',
  '                                 pick the model for task writing-eval',
  '  --json                         print the JSON verdict instead of the table',
  '  --help                         print this help and exit 0',
  '',
  'Exit code: 0 for every verdict (pass|fail|insufficient), 2 for a usage error.',
].join('\n');

function parseArgs(argv) {
  const opts = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    let flag = String(argv[i]);
    let inline = null;
    const eq = flag.indexOf('=');
    if (flag.startsWith('--') && eq > 0) {
      inline = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    if (flag === '--json' || flag === '--help') {
      if (inline != null) return { error: `${flag} takes no value` };
      opts[flag === '--json' ? 'json' : 'help'] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) return { error: `unknown argument ${argv[i]}` };
    const value = inline != null ? inline : argv[i + 1];
    if (value == null || value === '') return { error: `${flag} needs a value` };
    if (inline == null) i += 1;
    const key = VALUE_FLAGS.get(flag);
    if (INTEGER_FLAGS.has(key)) {
      if (!/^\d+$/.test(String(value))) return { error: `${flag} must be a non-negative integer` };
      opts[key] = Number(value);
    } else {
      opts[key] = String(value);
    }
  }
  if (!opts.help && !REGISTERS.includes(opts.register) && !PAIR_SURFACES.includes(opts.surface)) {
    return { error: '--register message|document is required' };
  }
  if (!opts.help && opts.surface !== undefined && !PAIR_SURFACES.includes(opts.surface)) {
    return { error: `--surface must be one of ${PAIR_SURFACES.join('|')}` };
  }
  return opts;
}

function formatTable(result) {
  const lines = [
    `writing-eval task=${result.task} register=${result.register} n=${result.n} k=${result.k} seed=${result.seed} model=${result.model}`,
    `failed_items=${result.failed_items}`,
    'condition  chrF      numbers_kept',
  ];
  for (const [name, metrics] of Object.entries(result.conditions)) {
    lines.push(`${name.padEnd(10)} ${metrics.chrf.toFixed(4).padStart(9)} ${metrics.numbers_kept.toFixed(4)}`);
  }
  const show = (label, delta, total) => lines.push(
    `${label}: mean=${delta.mean.toFixed(4)} ci95=[${delta.ci95[0].toFixed(4)}, ${delta.ci95[1].toFixed(4)}]`
    + ` wins=${delta.wins}/${total} mde=${delta.mde.toFixed(4)} verdict=${delta.verdict}`,
  );
  show('pairs-neutral', result.delta_pairs_vs_neutral, result.n - result.failed_items);
  if (result.delta_profile_vs_pairs) show('profile-pairs', result.delta_profile_vs_pairs, result.n - result.failed_items);
  lines.push(`gate: ${result.gate}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- CLI wiring

/** Open the brain the normal way — provider rows/keys are read from it (never closed here). */
function defaultInitBrain() {
  require('../brain').ensureDb();
}

/**
 * The production `complete` seam: one unattended completion through the role resolver, which owns
 * "which model does this call use" (task 'writing-eval'). `model` is an explicit registry id or null.
 * The brain is already open — main() calls initBrain() first — and is passed by reference, never closed.
 */
function defaultMakeComplete({ model = null } = {}) {
  const brain = require('../brain');
  const { completeForRole } = require('../llm/model-roles');
  return async (messages, { maxTokens } = {}) => completeForRole({
    brain,
    task: 'writing-eval',
    messages,
    maxTokens,
    model,
  });
}

/**
 * The production JUDGE seam: one unattended completion through the role resolver, task
 * 'writing-eval-judge' (a TASK_ROLE key in packages/agent/llm/model-roles.js, mapped to the `background`
 * role — no model id is named here, per tools/lint-model-roles.js). Same wiring rules as
 * `defaultMakeComplete`: the brain is opened the normal way first and passed by reference, never
 * closed here. Only runEval's judge path builds it; tests always inject their own seam.
 */
function defaultJudgeComplete() {
  const brain = require('../brain');
  const { completeForRole } = require('../llm/model-roles');
  return async (messages, { maxTokens } = {}) => completeForRole({
    brain,
    task: 'writing-eval-judge',
    messages,
    maxTokens,
  });
}

/**
 * The CLI entrypoint.
 *
 * @param {string[]} argv
 * @param {object} [deps] injection seams: complete, makeComplete, initBrain, judgeComplete, stdout,
 *   stderr. The voice judge and the acceptance rule need no seam — both are required at the head of
 *   this file — so a CLI run reports a live voice axis with no wiring in packages/agent/bin/writing-eval.js.
 */
async function main(argv, deps = {}) {
  const out = deps.stdout || process.stdout;
  const err = deps.stderr || process.stderr;
  const opts = parseArgs(argv);
  if (opts.error) {
    err.write(`writing-eval: ${opts.error}\n${HELP}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    out.write(`${HELP}\n`);
    return;
  }

  const evalOpts = {
    register: opts.register,
    surface: opts.surface,
    n: opts.n,
    k: opts.k,
    seed: opts.seed,
    pairsFile: opts.pairsFile,
    db: opts.db,
  };
  if (opts.withProfile) evalOpts.profile = fs.readFileSync(opts.withProfile, 'utf8');

  let complete = deps.complete || null;
  if (!complete) {
    // Building the seam opens the brain FIRST: the role resolver and its provider clients read
    // provider rows/credentials from it (the same order packages/agent/bin/accepted-finals-scan.js and
    // packages/agent/scripts/ab-rebuild.js use). Nothing here closes it — the brain module owns that
    // connection — and the pairs-from-brain path keeps its OWN read-only handle (collectPairs).
    // An injected `complete` skips both steps entirely.
    (deps.initBrain || defaultInitBrain)();
    complete = (deps.makeComplete || defaultMakeComplete)({ model: opts.model || null });
  }

  const seams = {};
  if (typeof deps.judgeComplete === 'function') seams.judgeComplete = deps.judgeComplete;
  const result = await runEval({ ...evalOpts, complete, ...seams });
  if (opts.json || result.gate === 'insufficient') out.write(`${JSON.stringify(result, null, 2)}\n`);
  else out.write(`${formatTable(result)}\n`);
}

module.exports = {
  runEval,
  // Lists the judge's constants and helpers under this module; they live in the leaf module
  // (memory/writing-eval-judge.js) and are re-exported here so the doc's import paths hold.
  JUDGE_REFS,
  JUDGE_BATCH,
  SEED_JUDGE_REFS,
  SEED_JUDGE_ORDER,
  JUDGE_CONTROL_INSTRUCTION,
  runVoiceJudge,
  selectJudgeRefs,
  parseArgs,
  buildPrompt,
  parseStringArray,
  pairedBootstrap,
  mulberry32,
  seededShuffle,
  numbersKept,
  loadPairsFromFile,
  loadPairsFromBrain,
  formatTable,
  main,
  defaultInitBrain,
  defaultMakeComplete,
  defaultJudgeComplete,
  normalizeCompletion,
  sampleVariance,
  mdeOf,
  nRequired,
  deltaVerdict,
  varianceComponents,
  PAIRS_INSTRUCTION,
  HELP,
  BATCH_SIZE,
  BOOTSTRAP_RESAMPLES,
  MIN_HELDOUT,
  SPLITS,
  DEFAULT_SAMPLES,
  MDE_UNDERPOWERED,
  // The pair order and the whole-pair walk are no longer re-exported here — they live in
  // the cycle-free `memory/writing-pair-order.js`, and the rule renderer in
  // `memory/writing-rules-render.js`; a test imports those modules directly (one definition each).
  lengthStats,
};
