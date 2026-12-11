'use strict';

// The pack's whole-message
// READ/RENDER surface, as a LEAF module.
//
// WHY THIS FILE EXISTS (test-reach ratchet, tools/test-reach-lint.js `largestCycle`): memory/writing-pack.js
// sits inside the repository's largest import cycle. Every whole-message module it requires
// (memory/writing-message-pairs.js, memory/writing-structure.js, memory/writing-message-eval.js) reaches
// the brain (`../brain`, `./owner-rows`, `./voice-rows`, `../loops/brain-write`), so requiring any of them
// from the pack adds it to that cycle. The read/render pieces the pack actually needs are PURE, so they
// live here instead: a module that reaches NO cycle member. The pack requires only this file.
//
// It CONSTRUCTS no database, opens no flag, writes nothing and calls no model: every read takes the
// caller's `brainDb` handle. The moved names are re-exported by their original modules
// (memory/writing-structure.js, memory/writing-message-pairs.js, memory/writing-message-eval.js,
// memory/owner-rows.js, memory/voice-rows.js, memory/writing-pairs.js) so no caller changes. The
// write/build paths (`brainWrite`, `writeMemoryRow`, `defaultComplete`, `buildMessagePairs`, `buildPairs`)
// stay where they are.
//
// privacy: nothing here logs or returns an item's text beyond the caller's own read.

const crypto = require('node:crypto');
const {
  PAIR_SURFACES, cleanExemplarText, exemplarQuality, registerOfPairSurface,
} = require('../lib/exemplar-text');
const aiShingleIndex = require('../lib/ai-shingle-index');
const envFlags = require('../lib/env-flags');
// classifyAuthorship is the ONE authorship classifier (brain/agent-memory-evidence.js:225). That module
// reaches no cycle member, so re-adding its edge here keeps this file a leaf.
const { classifyAuthorship } = require('../brain/agent-memory-evidence');
// (memory/accept-support.js): the ONE Wilson bound and the ONE reported-precision round.
const { round, wilsonLower } = require('./accept-support');
// The ONE whole-pair character walk (writing-pair-order.js `withinPairsBudget`).
const { withinPairsBudget } = require('./writing-pair-order');

const VOICE_SOURCE = 'memda-writing';
const PAIR_TYPE = 'writing_pair';
// The row `unit` value; a sentence pair carries none, so `unit:'message'` tells the two layers apart.
const MESSAGE_UNIT = 'message';
// The message row-scan bounds (writing-message-pairs.js MESSAGE_ROW_LIMIT / SELECT_MESSAGE_ROW_LIMIT and
// writing-message-eval.js MESSAGE_ROW_LIMIT -- the same numbers).
const MESSAGE_ROW_LIMIT = 5000;
const SELECT_MESSAGE_ROW_LIMIT = 2000;

// The fixed content-brief instruction ("reverse instructions"). It is the ONLY prompt text
// in this read surface, and it names no fact: the facts come from the message.
//
// The build sends up to MESSAGE_BATCH numbered messages under this prompt and parses the reply with the
// sentence build's ONE parser (`parseStringArray`, memory/writing-pairs.js:430), which accepts ONLY a
// JSON array of strings, one string per message (`replies.length === batch.length`). The prompt must
// therefore state that format: a brief per numbered message, same order, same count. Facts stay one per
// line INSIDE each brief string (newlines within the JSON string).
const BRIEF_PROMPT = 'For each numbered message, list the facts, asks and decisions, one per line, in '
  + 'order. Write them plainly. Do not copy greetings, closings, phrasing, or formatting. Keep every '
  + 'number, date, name and link exactly. Return ONLY a JSON array of strings, one content brief per '
  + 'numbered message, same order, same count.';

// The message layer's ONE render (reused verbatim): the header the eval put
// before a block of whole-message pairs, and before the measured structure numbers.
const MESSAGE_PAIRS_HEADER = 'Message pairs (a content brief and how this person wrote the whole message):';
const MESSAGE_STRUCTURE_HEADER = "How this person's messages are shaped (measured from their own):";

// The kv key holding `{ [surface]: record }`, the same map shape `_runServeGate` writes under
// `writing-rules:serve` (memory/writing-serve.js), keyed per surface.
const MESSAGE_SERVE_KEY = 'writing-message-serve';

// --- the deterministic hash/split (moved verbatim from memory/writing-pairs.js:103/:162) ----------

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/** `heldout` for ~25% of originals, deterministically (first 8 sha256 hex as int mod 4 === 0). */
function splitOf(original) {
  return (parseInt(sha256Hex(original).slice(0, 8), 16) % 4) === 0 ? 'heldout' : 'train';
}

/** The build/read key on a SURFACE; anything else is a caller bug, never a guess. */
function normalizeSurface(surface, who = 'writing-message-read') {
  const value = String(surface ?? '').trim().toLowerCase();
  if (!PAIR_SURFACES.includes(value)) {
    throw new TypeError(`${who}: surface must be one of ${PAIR_SURFACES.join('|')} (got ${JSON.stringify(surface)})`);
  }
  return value;
}

function parseMetadata(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a legacy/unparsable metadata blob is not a message pair; the row is skipped
    return null;
  }
}

/** Whitespace tokens of a line (the `words` unit structureFeatures counts everywhere). */
function countWords(text) {
  return String(text ?? '').split(/\s+/).filter(Boolean).length;
}

// --- the structure profile (moved verbatim from memory/writing-structure.js) ----------------------

// An item is "long" when it has >= 3 paragraphs OR >= 150 words. Both numbers are serving switches
// on the owner's own data, never a style rule.
const STRUCTURE_LONG_PARAGRAPHS = 3;
const STRUCTURE_LONG_WORDS = 150;
// A served opening/closing form must clear this Wilson 95% lower bound of its share.
const STRUCTURE_FORM_WILSON_MIN = 0.05;
// Below this many train items a share is noise, so the profile is null rather than a guess.
const STRUCTURE_MIN_ITEMS = 20;
// "short" first/last line: at most this many whitespace tokens (the `share_short` measure).
const STRUCTURE_SHORT_LINE_WORDS = 5;
// The row-scan bound, the same bound the pair candidate read uses (writing-pairs.js CANDIDATE_ROW_LIMIT).
const STRUCTURE_ROW_LIMIT = 5000;

// A list line starts (after optional spaces) with `-`, `*`, `•` or `\d+[.)]` then a space.
const LIST_LINE_RE = /^[ \t]*(?:[-*•]|\d+[.)]) /;
// An ATX heading line: 1-6 `#`, then a space.
const HEADING_LINE_RE = /^#{1,6} /;
// The punctuation a form's trailing end is stripped of (normalizeForm).
const TRAILING_PUNCTUATION_RE = /[\p{P}]+$/u;

/** The one flag that turns the structure profile on (default ON in source). */
function structureOn() {
  return envFlags.boolFlag('MEMDA_WRITING_STRUCTURE', true);
}

/** The served form of a line: lowercase, trimmed, trailing punctuation stripped. */
function normalizeForm(line) {
  return String(line ?? '').trim().toLowerCase().replace(TRAILING_PUNCTUATION_RE, '').trim();
}

/**
 * The generic structural features of one text. CRLF is normalized first. `paragraphs` counts EVERY
 * non-empty block between blank lines -- deliberately not `paragraphsOf`'s word floor. `words` is
 * whitespace tokens. `first_line` / `last_line` are the first / last non-empty line, trimmed.
 * @param {unknown} text
 * @returns {{words:number, paragraphs:number, list_lines:number, heading_lines:number, first_line:string, last_line:string}}
 */
function structureFeatures(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0);
  const paragraphs = normalized
    .split(/\n[ \t]*\n/)
    .filter((block) => block.trim().length > 0).length;

  return {
    words: countWords(normalized),
    paragraphs,
    list_lines: lines.filter((line) => LIST_LINE_RE.test(line)).length,
    heading_lines: lines.filter((line) => HEADING_LINE_RE.test(line)).length,
    first_line: nonEmpty.length ? nonEmpty[0] : '',
    last_line: nonEmpty.length ? nonEmpty[nonEmpty.length - 1] : '',
  };
}

/** Nearest-rank percentile of an unsorted numeric sample (`p` in 0..100); null for an empty sample. */
function nearestRank(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.min(Math.max(Math.ceil((p / 100) * sorted.length), 1), sorted.length);
  return sorted[rank - 1];
}

/** The three reported percentiles, nearest-rank. */
function percentiles(values) {
  return {
    p10: nearestRank(values, 10),
    p50: nearestRank(values, 50),
    p90: nearestRank(values, 90),
  };
}

/**
 * The opening or closing profile over one line per item: the share of items whose line is short
 * (<= STRUCTURE_SHORT_LINE_WORDS words), and the normalized SHORT forms whose Wilson 95% lower bound of
 * share (count / n) clears STRUCTURE_FORM_WILSON_MIN, sorted by share desc.
 */
function lineProfile(lines, n) {
  let shortCount = 0;
  const counts = new Map();
  for (const line of lines) {
    if (countWords(line) > STRUCTURE_SHORT_LINE_WORDS) continue;
    shortCount += 1;
    const form = normalizeForm(line);
    counts.set(form, (counts.get(form) || 0) + 1);
  }

  const forms = [...counts.entries()]
    .map(([text, count]) => ({ text, count, share: round(count / n) }))
    .filter((form) => wilsonLower(form.count, n) >= STRUCTURE_FORM_WILSON_MIN)
    .sort((a, b) => b.share - a.share || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
    .map(({ text, share }) => ({ text, share }));

  return { share_short: round(shortCount / n), forms };
}

/**
 * The owner-row primitives this leaf CANNOT require: `memory/owner-rows.js#pairSurfacePredicate` and
 * `memory/voice-rows.js#resolveSelfDmChannel` both live in modules that reach the largest import cycle,
 * so requiring them here would defeat the whole point of this file. They are CALLER-INJECTED instead;
 * every entry point that reads owner rows takes `ownerRows` and refuses to guess.
 * @param {unknown} ownerRows
 * @returns {{surfacePredicate:Function, selfDmChannel:Function}}
 */
function requireOwnerRows(ownerRows) {
  if (!ownerRows || typeof ownerRows.surfacePredicate !== 'function' || typeof ownerRows.selfDmChannel !== 'function') {
    throw new TypeError('writing-message-read: ownerRows { surfacePredicate, selfDmChannel } is required');
  }
  return ownerRows;
}

/**
 * The per-row half of `candidateUnits`: the owner's CLEANED text for ONE `memories` row, or null when
 * the row is not owner voice. The steps, in this order and no other, are exactly the ones
 * `candidateUnits` applies before its sentence split:
 *
 *   1. the owner's own Slack self-DM channel is instruction, not voice -> null;
 *   2. `classifyAuthorship` must type the row `owner` and must not flag it `ai_assisted` -> null;
 *   3. `cleanExemplarText` then `exemplarQuality(cleaned).ok` (too_short | mostly_links) -> null.
 *
 * Exported so writing-pairs.js, writing-message-pairs.js and `structureItems` read owner rows through the SAME
 * filter instead of restating it. The sentence split is the caller's, never this function's.
 *
 * @param {object} row a `memories` row (content / source_channel / source / memory_type / metadata)
 * @param {{selfDmChannel?:string|null, aiShingleIndex?:object}} [ctx] resolved once per scan
 * @returns {string|null}
 */
function ownerRowText(row, { selfDmChannel = null, aiShingleIndex: index = undefined } = {}) {
  // The owner's own Slack self-DM sends are instruction, not voice -- checked before any gate.
  if (selfDmChannel && String(row.source_channel || '') === selfDmChannel) return null;
  const { author, ai_assisted } = classifyAuthorship(row, { aiShingleIndex: index });
  if (author !== 'owner' || ai_assisted) return null;

  const cleaned = cleanExemplarText(row.content);
  if (!exemplarQuality(cleaned).ok) return null; // too_short | mostly_links, the same floor as the pack
  return cleaned;
}

/**
 * The owner's WHOLE cleaned messages for one surface: `candidateUnits`' per-row half without the
 * sentence split. Not exported -- `structureProfile` is the only reader.
 * @param {{surface:string, brainDb?:object, aiShingleIndex?:object, ownerRows?:object}} args
 * @returns {string[]}
 */
function structureItems({ surface, brainDb, aiShingleIndex: index = undefined, ownerRows } = {}) {
  const surf = normalizeSurface(surface, 'writing-structure');
  if (!brainDb || typeof brainDb.prepare !== 'function') return [];
  const readers = requireOwnerRows(ownerRows);

  // The live AI-paste index decides when this process already has one; otherwise the flag a
  // relabel backfill stamped on the row's metadata is honoured (peek never pays the build).
  const pasteIndex = index === undefined ? aiShingleIndex.peekAiShingleIndex() : index;
  const selfDmChannel = readers.selfDmChannel(brainDb);

  let rows;
  try {
    rows = brainDb.prepare(
      `SELECT id, content, source, source_channel, memory_type, direction, metadata, timestamp FROM memories
        WHERE ${readers.surfacePredicate(surf).sql}
        ORDER BY timestamp DESC LIMIT ?`,
    ).all(STRUCTURE_ROW_LIMIT);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no owner rows to profile
    return [];
  }

  const items = [];
  for (const row of rows) {
    // self-DM skip, authorship, clean + quality gate: the one per-row filter, `ownerRowText` above.
    const cleaned = ownerRowText(row, { selfDmChannel, aiShingleIndex: pasteIndex });
    if (cleaned !== null) items.push(cleaned);
  }
  return items;
}

/**
 * The structure profile for one surface, computed over the owner's TRAIN-split cleaned whole
 * messages. `null` when fewer than STRUCTURE_MIN_ITEMS train items exist. No LLM, no hand-written style
 * knowledge.
 * @param {{surface:string, brainDb?:object}} args
 * @returns {null|{
 *   n:number, long_share:number,
 *   words:{p10:number,p50:number,p90:number}, paragraphs:{p10:number,p50:number,p90:number},
 *   list_share:number, heading_share:number,
 *   opener:{share_short:number, forms:Array<{text:string, share:number}>},
 *   closer:{share_short:number, forms:Array<{text:string, share:number}>},
 * }}
 */
function structureProfile({ surface, brainDb, ownerRows } = {}) {
  const items = structureItems({ surface, brainDb, ownerRows }).filter((text) => splitOf(text) === 'train');
  const n = items.length;
  if (n < STRUCTURE_MIN_ITEMS) return null;

  const features = items.map(structureFeatures);
  const longCount = features
    .filter((f) => f.paragraphs >= STRUCTURE_LONG_PARAGRAPHS || f.words >= STRUCTURE_LONG_WORDS).length;

  return {
    n,
    long_share: round(longCount / n),
    words: percentiles(features.map((f) => f.words)),
    paragraphs: percentiles(features.map((f) => f.paragraphs)),
    list_share: round(features.filter((f) => f.list_lines >= 1).length / n),
    heading_share: round(features.filter((f) => f.heading_lines >= 1).length / n),
    opener: lineProfile(features.map((f) => f.first_line), n),
    closer: lineProfile(features.map((f) => f.last_line), n),
  };
}

// --- the message-pair read path (moved verbatim from memory/writing-message-pairs.js:314-398) ------

/** The prompt identity stored on every message row so a prompt change retires them all. */
function briefPromptSha() {
  return sha256Hex(BRIEF_PROMPT).slice(0, 16);
}

/** The flag that turns the message layer on, read through the shared parser, default ON. */
function messagePairsOn() {
  return envFlags.boolFlag('MEMDA_WRITING_MESSAGE_PAIRS', true);
}

/** A lowercased word SET (not shingle): the ranking unit for `content`. */
function wordSet(text) {
  return new Set(String(text ?? '').toLowerCase().split(/\s+/).filter(Boolean));
}

/** Word-set Jaccard: |A n B| / |A u B|; two empty sets score 0. */
function wordSetJaccard(a, b) {
  const left = wordSet(a);
  const right = wordSet(b);
  if (!left.size && !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  const union = left.size + right.size - shared;
  return union ? shared / union : 0;
}

/**
 * The message pairs the pack may serve for this request's surface: live (`revoked_at` null), current
 * prompt sha, train split, `unit:'message'` rows of the surface's REGISTER.
 *
 * With `content`, rows rank by word-set Jaccard against their brief (the drafter's own content is the
 * query), ties broken newest-first; without it, newest-first. Whole pairs are then taken in that order
 * until `budget` characters (`neutral + original`), whole-or-nothing. Read-only, cheap: pure SQL + JS.
 *
 * `brainDb` is REQUIRED here (this module opens no brain): a missing handle yields no pairs rather than
 * reaching for this process's own brain.
 *
 * @param {{surface:string, k?:number, budget?:number, content?:string|null, brainDb?:object}} args
 * @returns {Array<{neutral:string, original:string}>}
 */
function selectMessagePairs({ surface, k = 4, budget = 8000, content = null, brainDb } = {}) {
  const surf = normalizeSurface(surface, 'writing-message-pairs');
  const want = Math.max(0, Math.floor(Number(k) || 0));
  if (!want) return [];
  const db = brainDb;
  if (!db || typeof db.prepare !== 'function') return [];
  const register = registerOfPairSurface(surf);

  let rows;
  try {
    rows = db.prepare(
      `SELECT id, content, timestamp, metadata FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND json_extract(metadata, '$.unit') = ?
          AND json_extract(metadata, '$.built_with.prompt_sha') = ?
          AND json_extract(metadata, '$.split') = 'train'
          AND json_extract(metadata, '$.revoked_at') IS NULL
        LIMIT ?`,
    ).all(VOICE_SOURCE, PAIR_TYPE, register, MESSAGE_UNIT, briefPromptSha(), SELECT_MESSAGE_ROW_LIMIT);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no message pairs to serve
    return [];
  }

  const ranked = rows.map((row) => {
    const meta = parseMetadata(row.metadata);
    return {
      id: String(row.id),
      original: String(row.content ?? ''),
      neutral: typeof meta?.neutral === 'string' ? meta.neutral : '',
      timestamp: String(row.timestamp ?? ''),
      overlap: content == null ? 0 : wordSetJaccard(content, meta?.neutral),
    };
  }).sort((a, b) => (
    content == null
      ? (b.timestamp.localeCompare(a.timestamp) || b.id.localeCompare(a.id)) // newest first
      : ((b.overlap - a.overlap) || b.timestamp.localeCompare(a.timestamp) || b.id.localeCompare(a.id))
  ));

  // The ONE whole-pair character walk, reused verbatim.
  return withinPairsBudget(ranked, budget)
    .slice(0, want)
    .map((pair) => ({ neutral: pair.neutral, original: pair.original }));
}

// --- the render (moved verbatim from memory/writing-message-eval.js:240-280) ----------------------

/** The measured structure profile as plain numbers (reused verbatim). */
function renderStructureProfile(structure) {
  const value = (v) => (v == null ? 'n/a' : String(v));
  const triple = (p) => `${value(p && p.p10)}/${value(p && p.p50)}/${value(p && p.p90)}`;
  return [
    MESSAGE_STRUCTURE_HEADER,
    `messages: ${value(structure.n)}`,
    `words p10/p50/p90: ${triple(structure.words)}`,
    `paragraphs p10/p50/p90: ${triple(structure.paragraphs)}`,
    `long share: ${value(structure.long_share)}`,
    `list share: ${value(structure.list_share)}`,
    `heading share: ${value(structure.heading_share)}`,
    `short opening share: ${value(structure.opener && structure.opener.share_short)}`,
    `short closing share: ${value(structure.closer && structure.closer.share_short)}`,
  ].join('\n');
}

/**
 * The ONE render of the message layer's additions to a prompt, so the eval's A2–A4 arms and
 * the pack serve the SAME bytes. Either half may be omitted; both omitted renders ''. Whole-message
 * text keeps its own newlines (paragraphing is the form the layer teaches), so this block is a prompt BLOB
 * appended to the pack's own grammar, never a value parsed line by line.
 *
 * @param {{messagePairs?:Array<{neutral:string, original:string}>, structure?:object}} args
 * @returns {string}
 */
function renderMessageLayer({ messagePairs, structure } = {}) {
  const blocks = [];
  const pairs = Array.isArray(messagePairs) ? messagePairs : [];
  if (pairs.length) {
    const lines = [MESSAGE_PAIRS_HEADER];
    pairs.forEach((pair, index) => {
      lines.push(`${index + 1}.`);
      lines.push(`brief: ${String(pair && pair.neutral != null ? pair.neutral : '')}`);
      lines.push(`message: ${String(pair && pair.original != null ? pair.original : '')}`);
    });
    blocks.push(lines.join('\n'));
  }
  if (structure && typeof structure === 'object') blocks.push(renderStructureProfile(structure));
  return blocks.join('\n\n');
}

// --- the serve verdict read (moved verbatim from memory/writing-message-eval.js:220-236, 558-635) --

/**
 * The newest message-pair row's timestamp for a surface (`built_at`: the pair store's own clock at eval
 * time). Revoked rows do not count. `null` when the surface has no message-pair row.
 * @param {object} db an open brain handle
 * @param {string} surface
 * @returns {string|null}
 */
function newestMessageTimestamp(db, surface) {
  if (!db || typeof db.prepare !== 'function') return null;
  const register = registerOfPairSurface(surface);
  try {
    const row = db.prepare(
      `SELECT MAX(timestamp) AS newest FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.register') = ?
          AND json_extract(metadata, '$.unit') = ?
          AND json_extract(metadata, '$.revoked_at') IS NULL`,
    ).get(VOICE_SOURCE, PAIR_TYPE, register, MESSAGE_UNIT);
    return row && row.newest ? String(row.newest) : null;
  } catch {
    // expected: a brain without the memories table has no message-pair clock
    return null;
  }
}

/** The whole serve map from the open brain handle this module is given (a raw kv store, or a brain). */
function messageServeMap(kvOrDb) {
  let raw = null;
  try {
    if (kvOrDb && typeof kvOrDb.getKv === 'function') raw = kvOrDb.getKv(MESSAGE_SERVE_KEY);
    else if (kvOrDb && typeof kvOrDb.prepare === 'function') {
      const row = kvOrDb.prepare('SELECT value FROM kv_store WHERE key = ?').get(MESSAGE_SERVE_KEY);
      raw = row ? row.value : null;
    }
  } catch {
    // expected: a brain without kv_store (bootstrap) has no serve record yet
    return null;
  }
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    // expected: a malformed kv document is treated as absent, never a crash
    return null;
  }
}

/**
 * The serve verdict for one surface, or null when nothing may be served. Null when there is no
 * record, when its prompt sha is not the CURRENT content-brief sha, or when a message-pair row newer than
 * `built_at` exists (the store moved after the measurement — stale).
 *
 * `brainDb` is REQUIRED: the staleness check reads the newest message-pair row through it, so a missing
 * handle would silently skip staleness and serve a stale record. A bad handle throws.
 *
 * @param {{surface:string, brainDb:object}} args
 * @returns {object|null}
 */
function readMessageServeVerdict({ surface, brainDb } = {}) {
  const surf = normalizeSurface(surface, 'writing-message-eval');
  if (!brainDb || typeof brainDb.prepare !== 'function') {
    throw new TypeError('readMessageServeVerdict requires an open brainDb handle');
  }
  const map = messageServeMap(brainDb);
  const record = map && typeof map === 'object' ? map[surf] : null;
  if (!record || typeof record !== 'object') return null;
  if (record.prompt_sha !== briefPromptSha()) return null;
  const newest = newestMessageTimestamp(brainDb, surf);
  if (newest && (!record.built_at || newest > record.built_at)) return null;
  return record;
}

module.exports = {
  // surface + owner-row primitives
  requireOwnerRows,
  ownerRowText,
  sha256Hex,
  splitOf,
  normalizeSurface,
  parseMetadata,
  countWords,
  // the structure profile
  structureOn,
  structureFeatures,
  structureProfile,
  normalizeForm,
  STRUCTURE_LONG_PARAGRAPHS,
  STRUCTURE_LONG_WORDS,
  STRUCTURE_FORM_WILSON_MIN,
  STRUCTURE_MIN_ITEMS,
  STRUCTURE_SHORT_LINE_WORDS,
  // the message-pair read
  MESSAGE_UNIT,
  MESSAGE_ROW_LIMIT,
  BRIEF_PROMPT,
  briefPromptSha,
  messagePairsOn,
  selectMessagePairs,
  // the render + serve verdict
  MESSAGE_PAIRS_HEADER,
  MESSAGE_STRUCTURE_HEADER,
  MESSAGE_SERVE_KEY,
  renderMessageLayer,
  renderStructureProfile,
  newestMessageTimestamp,
  messageServeMap,
  readMessageServeVerdict,
};
