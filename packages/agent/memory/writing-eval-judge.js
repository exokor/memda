'use strict';

// The blind pairwise voice judge — "does this sound like the owner?" —
// asked with the owner's own reference messages and two candidates, and NOTHING else (no rule
// text, no profile text, no rewriter training pair).
//
//   pass 1  each item's two candidates are placed A/B by a seeded coin (SEED_JUDGE_ORDER)
//   pass 2  every item is swapped
//   an item supports the candidate BOTH passes picked, opposes the one both rejected, and is a TIE
//   otherwise — a tie is not counted, so a position-biased judge votes for nothing
//
// This module is a LEAF: it requires nothing from packages/agent/memory. The ONE acceptance rule
// memory/accept-support.js `acceptSupport` is handed in as the `accept` argument, so this module
// stays free of any support-vs-threshold comparison of its own and its unit tests can pass
// the rule — or a stub of it — directly. Production passes the real one: memory/writing-eval.js
// requires the rule from the leaf module and forwards it to runVoiceJudge.
//
// The validity pass alone is NOT validity. The reference messages were removed and this
// RAISES this judge's validity (wilson_low 0.78/0.74/0.71 with no refs vs 0.52/0.41/0.53 with them),
// so "original vs neutral" was reading the LLM paraphrase and the shorter text, not the author. The
// same items are therefore judged a SECOND time with the references withheld and
// the judge is `valid` only when the references measurably moved its picks. `judgePairs` also
// returns the raw per-pass letters so runVoiceJudge can report the cues, and the model its reply
// names for `judge_same_model`.

const JUDGE_REFS = 12;               // Reference messages shown to the judge
const JUDGE_BATCH = 10;              // Items per judge call (each item: 2 candidates)
const JUDGE_ATTEMPTS = 2;            // One retry per batch, then the whole run is incomplete
const MAX_JUDGE_REPLY_TOKENS = 2048; // one short A/B word per item, so 2048 is the honest ceiling
const SEED_JUDGE_REFS = 0x165667b1;  // (distinct from the eval's SEED_SPLIT/SHUFFLE/BOOTSTRAP)
const SEED_JUDGE_ORDER = 0xd3a2646c; // seeded coin order for the judge's A/B placement
const CUE_DECIMALS = 4;              // The reported precision of every cue ratio

const JUDGE_INSTRUCTION = 'For each item, answer A or B: which one was more likely written by the '
  + 'author of the reference messages? Judge voice only; both say the same thing.';
// The no-references CONTROL asks the same question with no author samples to read; its
// wording is pinned verbatim because it is what makes the references the only difference between the
// two passes. The control wording deliberately avoids any style claim about how the author writes,
// which this module must not inject, so it is dropped.
const JUDGE_CONTROL_INSTRUCTION = 'For each item, answer A or B: which one was more likely written by a '
  + 'person in their own words? Judge voice only; both say the same thing.';
const JUDGE_REPLY_LINE = 'Reply with a JSON array of "A" or "B", one answer per item, in order.';

/** One line of text: the judge sees sentences, never a paragraph layout. */
function oneLine(text) {
  return String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
}

/** mulberry32 — the repo's one seeded PRNG (memory/writing-eval.js :104 makes the same choice). */
function mulberry32(seed) {
  let state = Number(seed) >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(items, rand) {
  const out = items.slice();
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = Math.floor(rand() * (index + 1));
    [out[index], out[other]] = [out[other], out[index]];
  }
  return out;
}

/** The reply as text: a bare string or the `{content}` shape `completeForRole` returns. */
function replyText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.content === 'string') return value.content;
  return '';
}

/** The model id an object-shaped reply names (`completeForRole`'s `{content, model}`), else null. */
function replyModel(value) {
  if (value && typeof value === 'object' && typeof value.model === 'string' && value.model) return value.model;
  return null;
}

/** Round to `digits` decimals — the reported precision of every cue (memory/writing-eval.js `round`). */
function round(value, digits = CUE_DECIMALS) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

/**
 * Up to JUDGE_REFS reference messages, drawn with SEED_JUDGE_REFS from this surface's TRAIN
 * originals that are not among the rewriter's own k pairs (`exclude`), deduplicated. Held-out
 * originals are never references. `null` when fewer than JUDGE_REFS remain — the caller reports
 * `too_few_refs`; a rewriter that copies a phrase from its own prompt can never be rewarded by it.
 */
function selectJudgeRefs(trainOriginals, exclude = []) {
  const blocked = new Set((Array.isArray(exclude) ? exclude : []).map(oneLine));
  const pool = [];
  const seen = new Set();
  for (const text of Array.isArray(trainOriginals) ? trainOriginals : []) {
    const line = oneLine(text);
    if (!line || blocked.has(line) || seen.has(line)) continue;
    seen.add(line);
    pool.push(line);
  }
  if (pool.length < JUDGE_REFS) return null;
  return shuffled(pool, mulberry32(SEED_JUDGE_REFS)).slice(0, JUDGE_REFS);
}

/**
 * One judge prompt: the reference messages, then `Item i: A: … B: …` for each item of the
 * batch. `aSide[index]` is the item field ('x' | 'y') placed at A on this pass. With NO
 * references the reference block is omitted entirely and the CONTROL instruction replaces the
 * author-referring one — the items and the reply line are identical, so the references are the only
 * difference between a validity prompt and its control.
 */
function judgePairMessages(refs, batch, aSide) {
  const referenceMessages = (Array.isArray(refs) ? refs : []).map(oneLine).filter(Boolean);
  const lines = [];
  if (referenceMessages.length) {
    lines.push('Reference messages written by this author:');
    for (const ref of referenceMessages) lines.push(`- ${ref}`);
    lines.push('');
  }
  lines.push(referenceMessages.length ? JUDGE_INSTRUCTION : JUDGE_CONTROL_INSTRUCTION, '');
  batch.forEach((item, index) => {
    const a = aSide[index] === 'x' ? item.x : item.y;
    const b = aSide[index] === 'x' ? item.y : item.x;
    lines.push(`Item ${index + 1}: A: ${oneLine(a)} B: ${oneLine(b)}`);
  });
  lines.push('', JUDGE_REPLY_LINE);
  return [{ role: 'user', content: lines.join('\n') }];
}

/** A JSON array of exactly `expected` `A`/`B` answers, or null when the reply is not one. */
function parseChoices(reply, expected) {
  const text = replyText(reply).trim();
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
    if (!Array.isArray(parsed) || parsed.length !== expected) continue;
    const out = [];
    for (const entry of parsed) {
      const value = String(entry).trim().toUpperCase();
      if (value !== 'A' && value !== 'B') break;
      out.push(value);
    }
    if (out.length === expected) return out;
  }
  return null;
}

/** One completion; a transport failure answers null so the caller drops what it carried. */
async function safeComplete(complete, messages) {
  try {
    return await complete(messages, { maxTokens: MAX_JUDGE_REPLY_TOKENS });
  } catch {
    return null; // expected: a transport failure is an "unusable reply", not a verdict
  }
}

const other = (side) => (side === 'x' ? 'y' : 'x');

/**
 * Judge every item twice with the candidates swapped, and keep a vote only where the two passes
 * agree.
 *
 * @param {{refs:string[], items:{x:string,y:string}[], complete:Function, seed?:number}} args
 * @returns {Promise<{outcomes:('x'|'y'|'tie')[], calls:number, incomplete:boolean,
 *   passes:{first:('A'|'B')[]|null, second:('A'|'B')[]|null, firstSide:('x'|'y')[]},
 *   model:string|null}>} `outcomes[i]` is 'x'/'y' when both passes picked that side, 'tie' otherwise.
 *   `incomplete` — a batch whose two replies were both unusable makes the whole judgment
 *   incomplete — never a verdict. `passes` is the raw material of the cues: each pass's 'A'/'B'
 *   letters (`null` for a pass that never completed) and the item field pass 1 placed at A.
 */
async function judgePairs({ refs, items, complete, seed = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const none = { outcomes: list.map(() => 'tie'), calls: 0, incomplete: false };
  if (!list.length) return { ...none, passes: { first: null, second: null, firstSide: [] }, model: null };
  if (typeof complete !== 'function') {
    throw new TypeError('judgePairs requires a complete(messages, { maxTokens }) function');
  }
  const referenceMessages = (Array.isArray(refs) ? refs : []).map(oneLine).filter(Boolean);
  const random = mulberry32(Number.isInteger(seed) ? seed : 0);
  // Pass 1 places each item's x at A with probability 1/2; pass 2 swaps every item.
  const firstSide = list.map(() => (random() < 0.5 ? 'x' : 'y'));
  const secondSide = firstSide.map(other);

  let calls = 0;
  let model = null;
  // A pass returns both the raw 'A'/'B' letters (the cue input) and the side each one picked.
  const runPass = async (aSide) => {
    const letters = [];
    const picked = [];
    for (let start = 0; start < list.length; start += JUDGE_BATCH) {
      const batch = list.slice(start, start + JUDGE_BATCH);
      const side = aSide.slice(start, start + JUDGE_BATCH);
      const messages = judgePairMessages(referenceMessages, batch, side);
      let answers = null;
      for (let attempt = 0; attempt < JUDGE_ATTEMPTS && answers === null; attempt += 1) {
        calls += 1;
        const reply = await safeComplete(complete, messages);
        // The model id may ride on the reply object (completeForRole's `{content, model}`) OR on
        // the seam itself (`.model`, the shape the rewriter seam memory/writing-rules.js sets). A judge
        // seam shaped like the rewriter's returns a bare string, so read the seam's own property too.
        model = model || replyModel(reply)
          || (typeof complete.model === 'string' && complete.model ? complete.model : null);
        answers = parseChoices(reply, batch.length);
      }
      if (answers === null) return null;
      answers.forEach((answer, index) => {
        letters.push(answer);
        picked.push(answer === 'A' ? side[index] : other(side[index]));
      });
    }
    return { letters, picked };
  };

  const first = await runPass(firstSide);
  // A pass that could not be read at all already makes the judgment incomplete, so the second
  // pass is not spent on it.
  const second = first === null ? null : await runPass(secondSide);
  const passes = { first: first ? first.letters : null, second: second ? second.letters : null, firstSide };
  if (first === null || second === null) return { ...none, calls, incomplete: true, passes, model };
  return {
    outcomes: list.map((item, index) => (first.picked[index] === second.picked[index] ? first.picked[index] : 'tie')),
    calls,
    incomplete: false,
    passes,
    model,
  };
}

/** `{x, y, tie}` counts of a `judgePairs` outcome list. */
function countOutcomes(outcomes) {
  const counts = { x: 0, y: 0, tie: 0 };
  for (const outcome of Array.isArray(outcomes) ? outcomes : []) {
    if (outcome === 'x' || outcome === 'y') counts[outcome] += 1;
    else counts.tie += 1;
  }
  return counts;
}

/** The per-item label of an outcome list, as it appears in `items[].judge`. */
const labelsOf = (outcomes) => (Array.isArray(outcomes) ? outcomes.slice() : null);

/**
 * The cues the judge's own picks carry, for ONE pass — numbers only, and reported beside the
 * verdict, never a gate. `pass1_a_share`/`pass2_a_share` are the first-position pick rates (the
 * position bias), `ties_locked` counts the ties that sat on the same letter both passes (every tie
 * does), `picks_shorter` is the length cue on the items the judge decided, and
 * `original_shorter_share` is the confound's own denominator: how often x (the owner's original, or
 * the profile arm) simply is the shorter text.
 */
function cuesOf(passes, items, outcomes) {
  const count = items.length;
  if (!count) {
    return { pass1_a_share: 0, pass2_a_share: 0, ties_locked: 0, picks_shorter: 0, original_shorter_share: 0 };
  }
  const first = Array.isArray(passes && passes.first) ? passes.first : [];
  const second = Array.isArray(passes && passes.second) ? passes.second : [];
  const aShare = (letters) => round(letters.filter((letter) => letter === 'A').length / count);
  let decided = 0;
  let shorter = 0;
  items.forEach((item, index) => {
    const outcome = outcomes[index];
    if (outcome !== 'x' && outcome !== 'y') return;
    decided += 1;
    const picked = outcome === 'x' ? item.x : item.y;
    const rejected = outcome === 'x' ? item.y : item.x;
    if (String(picked).length < String(rejected).length) shorter += 1;
  });
  return {
    pass1_a_share: aShare(first),
    pass2_a_share: aShare(second),
    ties_locked: first.filter((letter, index) => outcomes[index] === 'tie' && letter === second[index]).length,
    picks_shorter: decided ? round(shorter / decided) : 0,
    original_shorter_share: round(items.filter((item) => String(item.x).length < String(item.y).length).length / count),
  };
}

/**
 * The whole voice axis: validity FIRST, and validity itself is
 * TWO passes — the references pass and the no-references control on the SAME items — so the references
 * must measurably move the judge's picks before the profile-vs-pairs comparison counts (`accept` is
 * memory/accept-support.js `acceptSupport`).
 *
 * @param {{refs:string[], validityItems:{x:string,y:string}[], comparisonItems?:object[]|null,
 *   complete:Function, accept:Function, seed?:number, retest?:boolean, rewriterModel?:string|null}} args
 * @returns {Promise<{axis:object, labels:{validity:Array|null, profile_vs_pairs:Array|null}, calls:number}>}
 *   `axis.judge` is `valid` only when BOTH the validity acceptance rule AND the `refs_gain` rule are
 *   ok; `axis.judge_same_model` is the model report (null when a seam names no model).
 */
async function runVoiceJudge({
  refs, validityItems, comparisonItems = null, complete, accept, seed = 0, retest = false,
  rewriterModel = null,
} = {}) {
  if (typeof accept !== 'function') {
    throw new TypeError('runVoiceJudge requires the acceptance rule as accept({supports, discordant})');
  }
  const items = Array.isArray(validityItems) ? validityItems : [];
  const orderSeed = (Number.isInteger(seed) ? seed : 0) ^ SEED_JUDGE_ORDER;
  const validity = await judgePairs({ refs, items, complete, seed: orderSeed });
  let calls = validity.calls;
  if (validity.incomplete) {
    return { axis: { judge: 'incomplete', reason: 'judge_incomplete' }, labels: null, calls };
  }

  // The CONTROL pass — the SAME items, the SAME order coin, NO references. A judge whose
  // picks do not move when the author's own messages are taken away was never reading them, so
  // the references add no signal and the axis is `judge_invalid`.
  const control = await judgePairs({ refs: [], items, complete, seed: orderSeed });
  calls += control.calls;
  if (control.incomplete) {
    return { axis: { judge: 'incomplete', reason: 'judge_incomplete' }, labels: null, calls };
  }

  const counted = countOutcomes(validity.outcomes);
  const accepted = accept({ supports: counted.x, discordant: counted.x + counted.y });
  const controlCounted = countOutcomes(control.outcomes);
  const controlAccepted = accept({ supports: controlCounted.x, discordant: controlCounted.x + controlCounted.y });
  // Per item: r = the references pass picked the owner's ORIGINAL (x); c = the control pass did.
  // `refs_gain` is the SAME acceptance rule read on the items the two passes disagree about — the only
  // items the references could have moved.
  let refsOnly = 0;
  let controlOnly = 0;
  items.forEach((item, index) => {
    const r = validity.outcomes[index] === 'x';
    const c = control.outcomes[index] === 'x';
    if (r && !c) refsOnly += 1;
    if (!r && c) controlOnly += 1;
  });
  const gain = accept({ supports: refsOnly, discordant: refsOnly + controlOnly });
  const judgeOk = accepted.ok && gain.ok;
  const judgeModel = validity.model || control.model || null;
  const axis = {
    judge: judgeOk ? 'valid' : 'judge_invalid',
    // A validity that failed keeps its own reason; otherwise the references added no signal.
    reason: judgeOk ? null : (accepted.ok ? 'refs_add_no_signal' : accepted.reason),
    // `supports` is the owner's ORIGINAL beating the neutral; `wilson_low` is the bound the rule
    // read (the report carries these numbers as they are).
    validity: {
      supports: counted.x,
      opposes: counted.y,
      ties: counted.tie,
      wilson_low: accepted.wilson_low,
    },
    // The control pass's own counts and bound, reported beside validity so the two passes can be
    // compared as numbers (reported, never gated).
    control: {
      supports: controlCounted.x,
      opposes: controlCounted.y,
      ties: controlCounted.tie,
      wilson_low: controlAccepted.wilson_low,
    },
    refs_gain: {
      refs_only: refsOnly,
      control_only: controlOnly,
      wilson_low: gain.wilson_low,
      ok: gain.ok,
    },
    // The position and length cues of the validity pass — numbers only, never a gate.
    cues: cuesOf(validity.passes, items, validity.outcomes),
    // The judge's own resolved model vs the rewriter's; null when either seam reports none.
    judge_same_model: rewriterModel && judgeModel ? judgeModel === rewriterModel : null,
  };
  const labels = { validity: labelsOf(validity.outcomes), profile_vs_pairs: null };

  // Judge the same items a second time (a different order coin) and report the share of items
  // whose outcome did not move. Reported, never gated — and measured on an invalid judge too, since
  // stability is a property of the judge whether or not its references carry signal.
  if (retest) {
    const again = await judgePairs({ refs, items, complete, seed: orderSeed + 1 });
    calls += again.calls;
    if (!again.incomplete) {
      axis.retest = {
        agree: validity.outcomes.filter((outcome, index) => outcome === again.outcomes[index]).length,
        of: items.length,
      };
    }
  }

  // The comparison counts only when the judge is valid on this surface; when it is not, no
  // profile_vs_pairs key is reported at all, so nothing can read a verdict off an invalid judge.
  if (judgeOk && Array.isArray(comparisonItems) && comparisonItems.length) {
    const comparison = await judgePairs({ refs, items: comparisonItems, complete, seed: orderSeed });
    calls += comparison.calls;
    if (comparison.incomplete) {
      return { axis: { judge: 'incomplete', reason: 'judge_incomplete' }, labels: null, calls };
    }
    const wins = countOutcomes(comparison.outcomes);
    const discordant = wins.x + wins.y;
    // X is the profile arm and y the pairs arm, so `supports` is profile support and the two
    // calls are the same rule with the roles swapped — the loser of the first is asked for a reason.
    const forward = accept({ supports: wins.x, discordant });
    const backward = accept({ supports: wins.y, discordant });
    axis.profile_vs_pairs = {
      supports: wins.x,
      opposes: wins.y,
      ties: wins.tie,
      wilson_low: forward.wilson_low,
      verdict: forward.ok ? 'better' : backward.ok ? 'worse' : 'no_difference',
    };
    labels.profile_vs_pairs = labelsOf(comparison.outcomes);
  }
  return { axis, labels, calls };
}

module.exports = {
  JUDGE_REFS,
  JUDGE_BATCH,
  MAX_JUDGE_REPLY_TOKENS,
  SEED_JUDGE_REFS,
  SEED_JUDGE_ORDER,
  JUDGE_INSTRUCTION,
  JUDGE_CONTROL_INSTRUCTION,
  JUDGE_REPLY_LINE,
  oneLine,
  mulberry32,
  replyText,
  replyModel,
  parseChoices,
  selectJudgeRefs,
  judgePairMessages,
  judgePairs,
  countOutcomes,
  cuesOf,
  runVoiceJudge,
};
