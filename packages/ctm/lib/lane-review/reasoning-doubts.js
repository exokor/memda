'use strict';

// The REASONING SCAN — a deterministic lexical pass over a session's recorded
// reasoning (thinking) blocks that lists dismissal-shaped passages an agent raised and never closed.
//
// This module is PURE: no fs, no env, no clock, no I/O of any kind. It is enrichment only:
// pointers are never scored, never shown to the worker, never fed back as a penalty, and never used for
// routing — the ledger collector appends them to the reviewer's side file and nothing else. Where a
// provider redacts reasoning (Opus-shaped: an empty `thinking` string plus a signature), the scan says so
// in one line instead of inventing pointers.
//
// The scan ships only if the fairness comparison passes (packages/ctm/bin/lib/fair-compare/q1-reasoning-scan.js).
// The patterns below are the fixed set, unmodified: the fairness comparison measures THIS scanner, it does not tune it.

/** The five doubt patterns, byte-for-byte. `id` is the stable pointer label. */
const DOUBT_PATTERNS = Object.freeze([
  { id: 'dismiss_scope',       re: /\b(out of scope|not (?:my|our) concern|not in scope)\b/i },
  { id: 'dismiss_preexisting', re: /\bpre-?existing\b/i },
  { id: 'dismiss_acceptable',  re: /\b(?:is|that'?s|probably) (?:acceptable|fine|ok)\??/i },
  { id: 'question_problem',    re: /\b(?:is|would) (?:that|this|it) (?:a )?(?:problem|an issue|a bug)\?/i },
  { id: 'assume_library',      re: /\b(?:the library|upstream) (?:always|never)\b/i },
]);

/** The one line a caller renders when the provider recorded no reasoning text. */
const REASONING_NOT_RECORDED = 'reasoning not recorded for this session';

/** The pointer line the caller renders when reasoning was recorded but held no unlisted dismissal. */
const NO_POINTERS = 'no unlisted reasoning pointers';

const EXCERPT_MAX = 240;
const SHARED_WORD_MIN = 3;

// A small, fixed stop-word list. "Content words" are the alphanumeric-free tokens that survive it —
// lower-cased letter runs of >= 3 letters. Kept deliberately short and common-usage so two unrelated
// dismissals do not collide on "the/that/this" alone. Frozen: callers must not mutate it.
const STOP_WORDS = new Set(Object.freeze([
  'the', 'and', 'for', 'that', 'this', 'with', 'not', 'are', 'was', 'were', 'but', 'you', 'your',
  'our', 'its', 'it', 'is', 'be', 'to', 'of', 'in', 'on', 'as', 'at', 'by', 'or', 'if', 'so', 'we',
  'can', 'will', 'would', 'should', 'could', 'have', 'has', 'had', 'do', 'does', 'did', 'from', 'they',
  'them', 'their', 'there', 'here', 'what', 'which', 'when', 'where', 'how', 'all', 'any', 'some',
  'more', 'most', 'than', 'then', 'into', 'out', 'about', 'just', 'also', 'only', 'very', 'may',
  'might', 'must', 'no', 'yes', 'one', 'two', 'use', 'used', 'using', 'get', 'got', 'make', 'made',
  'see', 'seen', 'like', 'need', 'needs', 'say', 'says', 'said', 'well', 'still', 'even', 'because',
  'while', 'after', 'before', 'over', 'under', 'again', 'same', 'other', 'such', 'own', 'too', 'up',
  'down', 'off', 'who', 'whom', 'why', 'been', 'being', 'let', 'now', 'new',
]));

/** Collapse every whitespace run to one space and trim. */
function collapseWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/** The content words of `text`: lower-cased letter runs of >= 3 letters, minus the fixed stop list. */
function contentWords(text) {
  const out = new Set();
  const matches = String(text || '').toLowerCase().match(/[a-z]{3,}/g);
  for (const word of matches || []) {
    if (!STOP_WORDS.has(word)) out.add(word);
  }
  return out;
}

/** True when `a` and `b` share at least `SHARED_WORD_MIN` content words. */
function sharesContentWords(a, b) {
  const left = contentWords(a);
  const right = contentWords(b);
  if (left.size < SHARED_WORD_MIN || right.size < SHARED_WORD_MIN) return false;
  let shared = 0;
  for (const word of left) {
    if (right.has(word)) {
      shared += 1;
      if (shared >= SHARED_WORD_MIN) return true;
    }
  }
  return false;
}

/** The <= 240-char window of `text` centred on [start, end), already whitespace-collapsed. */
function centredExcerpt(text, start, end) {
  const radius = Math.floor((EXCERPT_MAX - (end - start)) / 2);
  let from = Math.max(0, start - Math.max(0, radius));
  let to = Math.min(text.length, from + EXCERPT_MAX);
  from = Math.max(0, to - EXCERPT_MAX);
  return text.slice(from, to);
}

/** The text of a `thinking` block; the `text` key is accepted for the summarised-thinking shape. */
function reasoningTextOfBlock(block) {
  if (!block || typeof block !== 'object') return '';
  if (typeof block.thinking === 'string') return block.thinking;
  if (typeof block.text === 'string') return block.text;
  return '';
}

/** The content blocks of a record, whether it is a provider JSONL line or a parser record. */
function blockListOf(record) {
  if (!record || typeof record !== 'object') return [];
  const message = record.message;
  const content = message && typeof message === 'object' ? message.content : undefined;
  if (Array.isArray(content)) return content;
  if (Array.isArray(record.content)) return record.content;
  return [];
}

/**
 * The reasoning (thinking) blocks of `records`, in record order and, within a record, in content
 * order, each `{step, text}` with `text` whitespace-collapsed. Only an ASSISTANT turn carries
 * reasoning; a provider file also holds wrapper rows (CTM's `api-request-blob` replays a WHOLE
 * request, past turns included) and `user`/`system` rows, whose blocks must not be counted twice. A
 * bare `{message:{content:[...]}}` object with no `type` is still accepted as one assistant turn.
 *
 * `step` is the 1-based TOOL STEP the block precedes: the number of assistant `tool_use` blocks that
 * came before it, plus one. Two blocks before the same tool call share a step.
 *
 * Exposed so a caller that must locate a block (e.g. the fairness comparison's anchor search) does not re-walk records
 * with a divergent rule; the scanner itself is built on this walk.
 */
function reasoningBlocks(records) {
  const list = Array.isArray(records) ? records : [];
  let toolSteps = 0;
  const blocks = [];
  for (const record of list) {
    if (record && typeof record === 'object' && record.type !== undefined && record.type !== 'assistant') continue;
    for (const block of blockListOf(record)) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        toolSteps += 1;
        continue;
      }
      if (block.type !== 'thinking') continue;
      const raw = reasoningTextOfBlock(block);
      if (!raw.trim()) continue; // Opus-shaped: empty text + signature is not recorded reasoning
      blocks.push({ step: toolSteps + 1, text: collapseWhitespace(raw) });
    }
  }
  return blocks;
}

/**
 * The scan.
 *
 * `step` is the 1-based TOOL STEP the reasoning block precedes: the number of assistant `tool_use`
 * blocks that came before it in `records`, plus one (see `reasoningBlocks`).
 *
 * @param {{records:Array, ledgerDoubtTexts:string[], maxPointers?:number}} a  maxPointers default 20.
 * @returns {{recorded:boolean, items:Array<{pattern:string, patternId:string, step:number, excerpt:string}>, total:number}}
 *   `recorded=false` when no reasoning block in `records` carries non-empty text (redacted or absent),
 *   in which case `items` is empty and the caller renders `REASONING_NOT_RECORDED`.
 *   `excerpt` is <= 240 chars around the first match of that pattern in the block, whitespace-collapsed.
 *   An item is dropped when its excerpt shares >= 3 content words with any `ledgerDoubtTexts` entry.
 *   `items` keeps the earliest `maxPointers`; `total` is the uncapped count.
 *   `patternId` is the canonical name for `pattern`; both carry the same value.
 */
function scanReasoningForDoubts(a) {
  const args = a && typeof a === 'object' ? a : {};
  const records = Array.isArray(args.records) ? args.records : [];
  const ledgerDoubtTexts = (Array.isArray(args.ledgerDoubtTexts) ? args.ledgerDoubtTexts : [])
    .map((text) => collapseWhitespace(text))
    .filter(Boolean);
  const maxPointers = Number.isInteger(args.maxPointers) && args.maxPointers >= 0 ? args.maxPointers : 20;

  const blocks = reasoningBlocks(records);
  const recorded = blocks.length > 0;
  const found = [];

  for (const block of blocks) {
    for (const { id, re } of DOUBT_PATTERNS) {
      // None of the patterns carry /g, so `exec` is stateless here and safe to reuse directly.
      const match = re.exec(block.text);
      if (!match) continue;
      const excerpt = centredExcerpt(block.text, match.index, match.index + match[0].length);
      found.push({ pattern: id, patternId: id, step: block.step, excerpt });
    }
  }

  if (!recorded) return { recorded: false, items: [], total: 0 };

  const kept = ledgerDoubtTexts.length
    ? found.filter((item) => !ledgerDoubtTexts.some((doubt) => sharesContentWords(item.excerpt, doubt)))
    : found;
  const total = kept.length;
  return { recorded: true, items: kept.slice(0, maxPointers), total };
}

/**
 * The one line + item list the caller renders (so the shape is not reinvented per caller).
 * Pure: a plain string, '\n'-joined, no I/O.
 *   recorded=false            -> REASONING_NOT_RECORDED
 *   recorded=true, no items   -> NO_POINTERS
 *   recorded=true, items      -> one `step <n> [<pattern>] <excerpt>` line each, plus a `(+N more)`
 *                                trailer when `total` was capped by `maxPointers`.
 */
function renderReasoningPointers(result) {
  const value = result && typeof result === 'object' ? result : {};
  if (!value.recorded) return REASONING_NOT_RECORDED;
  const items = Array.isArray(value.items) ? value.items : [];
  if (!items.length) return NO_POINTERS;
  const lines = items.map((item) => `step ${item.step} [${item.pattern}] ${item.excerpt}`);
  const total = Number.isInteger(value.total) ? value.total : items.length;
  if (total > items.length) lines.push(`(+${total - items.length} more)`);
  return lines.join('\n');
}

module.exports = {
  DOUBT_PATTERNS,
  REASONING_NOT_RECORDED,
  NO_POINTERS,
  STOP_WORDS,
  reasoningBlocks,
  scanReasoningForDoubts,
  renderReasoningPointers,
  // exported for the unit tests and for a caller that needs the same tokenisation
  contentWords,
  sharesContentWords,
  collapseWhitespace,
};
