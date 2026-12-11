'use strict';

// Learn the owner's writing preferences from the owner's OWN
// FEEDBACK on drafts, and the owner's edits inside a Doc from CTM's snapshots of what an agent saw.
//
// No cues, no word lists: the only correction route today is a cue regex
// (`packages/shared/job-kind.js` matchVoiceCorrection) that matched 1 of 6 real corrections, and the rule it
// writes carries no `avoid` — so it is a note, never a violation. This module reads every
// (assistant draft -> the owner's next turn) exchange in the owner's own prose sessions and asks a
// FROZEN model (the same `completeForRole` seam the pair builder uses, task 'voice-feedback') to
// list the preferences the owner STATES plus any wording the owner supplied. Nothing here encodes a
// style rule, a cue word or a phrase list: the model proposes, and the OWNER'S OWN BYTES decide —
// an `evidence_quote` is kept only when it is a verbatim substring of the owner's turn, an `avoid`
// phrase only when it is a verbatim substring of the agent's draft, a rewrite only when BOTH sides
// are substrings of those two texts.
//
// (Doc edits are edit pairs): CTM records, per Docs document id, the text an agent wrote or read
// back (`agent_doc_snapshots`). When two consecutive snapshots of one document differ and no
// agent WRITE lies between them, the change is the owner's — its paragraphs are aligned (exact-equal
// anchors, then token Jaccard) and the moved paragraphs in the real-pair band become `edit` pairs
// through the pair store's one write door.
//
// Two handles are INJECTED and the caller owns opening/closing: `ctmDb` (CTM's conversation store,
// opened read-only) and `brainDb` (the brain). The pair door (`recordEditPair`) is injected as well —
// it is writing-pairs.js' own function, and this module must not require that file (see below).
//
// DEPENDENCY NOTE (lint/dependency-rules.json `cycleScope`, baseline cycles=0): writing-pairs.js
// requires THIS module (to register the job), so this module may not require writing-pairs.js or —
// transitively — accepted-finals.js (which requires writing-pairs.js) or writing-pack.js. The pair
// door therefore arrives as an injected seam, and the accepted-finals daily step as `deps.scanAcceptedFinals`
// (wired by the caller); the few constants that module would have supplied are copied below with
// their source named, and the tests assert the copies still match.

const crypto = require('node:crypto');

const { classifyJobKind } = require('@memda/shared/job-kind');
const aiShingleIndex = require('../lib/ai-shingle-index');
const { containsPii } = require('../lib/exemplar-text');
const brain = require('../brain');
const ctmSessionContext = require('./ctm-session-context');
const { writeMemoryRow } = require('./voice-rows');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// First run looks back this far ("the hub stored 0 rules" — a bounded first catch-up, never an
// unbounded history walk).
const DEFAULT_WINDOW_MS = 14 * DAY_MS;
// A session is in scope from its first owner-prose prompt until this long after its last one.
const SESSION_WINDOW_MS = 24 * HOUR_MS;
// Exchanges per run, and the row scan that feeds them.
const EXCHANGE_LIMIT = 200;
const ROW_SCAN_LIMIT = 20000;
const PROMPT_SCAN_LIMIT = 20000;
const DOC_ROW_LIMIT = 20000;
// One exchange is an agent draft the owner actually engaged with: a short fragment is not a draft,
// and a 4000+ char "turn" is a pasted document, not a reply about wording.
const MIN_DRAFT_CHARS = 200;
const MAX_FEEDBACK_CHARS = 4000;
// The draft rides into the prompt truncated; the owner's turn rides verbatim (it is the evidence).
const DRAFT_PROMPT_CHARS = 6000;
// At most this many extractor calls per run (a daily job on the home node, not a backfill).
const MAX_LLM_CALLS = 40;
const EXTRACT_MAX_TOKENS = 1200;
// The pack's own floor for a quotable evidence span (writing-pack.js EVIDENCE_MIN_CHARS).
const MIN_EVIDENCE_CHARS = 8;
// An `avoid` phrase is a searchable draft phrase: shorter than this is noise ("a"), longer is a
// paragraph, not a phrase.
const AVOID_MIN_CHARS = 2;
const AVOID_MAX_CHARS = 60;
const CHECKPOINT_KEY = 'voice-feedback:since_ms';

// Copied, not required: both live in modules this file may not require (see DEPENDENCY NOTE).
// EDIT_PAIR_MIN_OVERLAP / EDIT_PAIR_MAX_OVERLAP: memory/accepted-finals.js:55-56 (the real-pair band).
const EDIT_PAIR_MIN_OVERLAP = 0.3;
const EDIT_PAIR_MAX_OVERLAP = 0.95;
// memory/writing-pairs.js EDIT_PAIR_MAX_CHARS: one sentence-scale correction, never a whole document.
const EDIT_PAIR_MAX_CHARS = 1500;
// memory/writing-pack.js VOICE_SOURCE / RULE_TYPE (the voice store's own row identity).
const VOICE_SOURCE = 'memda-writing';
const RULE_TYPE = 'writing_rule';

// The extractor instruction. It is FIXED and owner-neutral: no owner text, no
// owner-specific rule, and no cue list — the whole document rides in the user turn.
const FEEDBACK_SYSTEM_PROMPT = 'You read a user\'s reply to a draft an assistant wrote for them. '
  + 'List only writing preferences the user states about the draft\'s wording or style, and any wording '
  + 'the user supplies to replace draft wording. Quote the user\'s exact words. Ignore requests about '
  + 'facts, content, formatting of documents, scheduling or tools. Return JSON: {"rules":[{"text":string,'
  + '"avoid":[string],"evidence_quote":string}],"rewrites":[{"draft_span":string,"owner_text":string}]}. '
  + 'avoid lists exact draft phrases the user rejects. Return {"rules":[],"rewrites":[]} when there are none.';

const WHITESPACE_RUN_RE = /\s+/g;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

// IDENTICAL to writing-pack.js voiceRuleSourceId(text): the same rule words are the same row on every
// machine, so this path and the explicit `memda_writing_record` door converge instead of duplicating.
function voiceRuleSourceId(text) {
  return `writing-rule:${sha256Hex(text).slice(0, 24)}`;
}

// The comparison form of one text: runs of whitespace collapse, so an LLM that normalizes whitespace
// while quoting still matches the owner's bytes.
function normalizeWhitespace(text) {
  return String(text ?? '').replace(WHITESPACE_RUN_RE, ' ').trim();
}

function parseMetadata(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: a legacy/unparsable metadata blob carries no evidence_quote to compare
  }
}

// A pasted transcript or a system block is not the owner telling us about wording: it is a paste.
function isPastedBlock(text) {
  const raw = String(text ?? '');
  return raw.trimStart().startsWith('<') || raw.includes('<pasted_content');
}

function isOwnerProse(text) {
  const kind = classifyJobKind(String(text ?? ''));
  return kind.family === 'prose' && kind.author === 'owner';
}

// The pair store's register for a CTM `surface` (memory/accepted-finals.js pairRegisterForSurface).
function pairRegisterForSurface(surface) {
  return surface === 'doc' || surface === 'card_doc' ? 'document' : 'message';
}

function tokensOf(text) {
  return new Set(aiShingleIndex.tokenize(text));
}

function tokenJaccard(left, right) {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

// --- the exchange read ---------------------------------------------------------------------

/**
 * The owner-prose sessions and the window in which each one is in scope. A session is in scope
 * from its FIRST `user_prompt` that `classifyJobKind` reads as prose the owner sends as themselves
 * until 24 h after its LAST such prompt.
 *
 * @returns {Map<string, {start:number, end:number}>} session_id -> scope window (ms)
 */
function ownerProseScopes(ctmDb, sinceMs) {
  let rows = [];
  try {
    rows = ctmDb.prepare(
      `SELECT session_id, text, created_at_ms FROM conversation_text_items_v2
        WHERE kind = 'user_prompt' AND created_at_ms >= ?
        ORDER BY created_at_ms ASC LIMIT ?`,
    ).all(Number(sinceMs) || 0, PROMPT_SCAN_LIMIT);
  } catch {
    return new Map(); // expected: no CTM store on this host, or a table shape without the v2 columns
  }
  const scopes = new Map();
  for (const row of rows) {
    if (!isOwnerProse(row.text)) continue;
    const key = String(row.session_id);
    const at = Number(row.created_at_ms);
    if (!scopes.has(key)) scopes.set(key, { start: at, end: at + SESSION_WINDOW_MS });
    else scopes.get(key).end = at + SESSION_WINDOW_MS;
  }
  return scopes;
}

/**
 * The (agent draft -> the owner's next turn) exchanges worth reading, newest `limit` first, in
 * time order. A draft is the `assistant_final` of a turn whose session is in scope and whose most
 * recent owner-prose prompt anchors its surface/genre; the feedback is the NEXT `user_prompt` in that
 * session (any prompt: a correction like `don't use "permanently"` is not prose-classified, which is
 * exactly why the old cue route missed it).
 *
 * @param {{prepare:Function}} ctmDb CTM's conversation store (read-only handle, caller-owned)
 * @param {{sinceMs?:number, limit?:number}} args
 * @returns {Array<{session_id:string, draft_item_id:*, draft_text:string, feedback_item_id:*,
 *   feedback_text:string, surface:(string|null), genre:(string|null), at_ms:number}>}
 */
function selectExchanges(ctmDb, { sinceMs = 0, limit = EXCHANGE_LIMIT } = {}) {
  if (!ctmDb || typeof ctmDb.prepare !== 'function') return [];
  let rows = [];
  try {
    rows = ctmDb.prepare(
      `SELECT item_id, session_id, turn_id, kind, text, created_at_ms FROM conversation_text_items_v2
        WHERE kind IN ('user_prompt', 'assistant_final') AND created_at_ms >= ?
        ORDER BY created_at_ms DESC, item_id DESC LIMIT ?`,
    ).all(Number(sinceMs) || 0, ROW_SCAN_LIMIT);
  } catch {
    return []; // expected: no CTM store on this host, or a table shape without the v2 columns
  }

  const scopes = ownerProseScopes(ctmDb, sinceMs);
  if (!scopes.size) return [];

  const bySession = new Map();
  for (const row of rows) {
    const key = String(row.session_id);
    if (!scopes.has(key)) continue; // not an owner-prose session at all
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(row);
  }

  const out = [];
  for (const [sessionId, items] of bySession) {
    const scope = scopes.get(sessionId);
    items.sort((left, right) => (Number(left.created_at_ms) - Number(right.created_at_ms))
      || (Number(left.item_id) - Number(right.item_id)));
    let anchor = null; // the most recent owner-prose prompt: the draft's surface/genre
    let draft = null; // the latest assistant_final that could be the turn's draft
    for (const item of items) {
      const at = Number(item.created_at_ms);
      if (at < scope.start || at > scope.end) continue; // outside the session's in-scope window
      if (item.kind === 'user_prompt') {
        const text = String(item.text ?? '');
        if (isOwnerProse(text)) {
          anchor = item;
          continue;
        }
        // The reply to the draft this session is looking at: it consumes the draft, so one draft is
        // never paired with two later turns.
        if (draft && anchor && text.length <= MAX_FEEDBACK_CHARS && !isPastedBlock(text)) {
          const kind = classifyJobKind(String(anchor.text ?? ''));
          out.push({
            session_id: sessionId,
            draft_item_id: draft.item_id,
            draft_text: String(draft.text ?? ''),
            feedback_item_id: item.item_id,
            feedback_text: text,
            surface: kind.surface ?? null,
            genre: kind.genre ?? null,
            at_ms: at,
          });
        }
        draft = null;
        continue;
      }
      // assistant_final: an unanchored turn (no owner-prose prompt before it) has no surface to read.
      draft = String(item.text ?? '').length >= MIN_DRAFT_CHARS ? item : null;
    }
  }

  out.sort((left, right) => (left.at_ms - right.at_ms) || (Number(left.draft_item_id) - Number(right.draft_item_id)));
  const cap = Math.max(0, Math.floor(Number(limit) || 0));
  return out.length > cap ? out.slice(out.length - cap) : out;
}

// --- the extractor -------------------------------------------------------------------------

/** The one prompt shape: the fixed instruction, then the draft (truncated) and the owner's turn. */
function feedbackMessages(exchange) {
  const draft = String(exchange?.draft_text ?? '').slice(0, DRAFT_PROMPT_CHARS);
  return [
    { role: 'system', content: FEEDBACK_SYSTEM_PROMPT },
    { role: 'user', content: `DRAFT:\n${draft}\n\nUSER REPLY:\n${String(exchange?.feedback_text ?? '')}` },
  ];
}

/** The first JSON object in a reply, or null (fences and prose around it are tolerated). */
function parseFirstJsonObject(reply) {
  const text = String(reply ?? '').trim();
  if (!text) return null;
  const attempts = [text];
  const open = text.indexOf('{');
  const close = text.lastIndexOf('}');
  if (open !== -1 && close > open) attempts.push(text.slice(open, close + 1));
  for (const attempt of attempts) {
    let parsed;
    try {
      parsed = JSON.parse(attempt);
    } catch {
      continue; // expected: not JSON on this attempt; the brace-sliced form is tried next
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  }
  return null;
}

/**
 * Production `complete`: `completeForRole` for the registered `voice-feedback` task (mapped to the
 * `background` role in llm/model-roles.js — no model id is ever named here). The resolved model is
 * recorded on the seam for the caller's own logging.
 */
function defaultComplete({ brainDb } = {}) {
  const seam = async (messages, { maxTokens } = {}) => {
    const { completeForRole } = require('../llm/model-roles');
    const result = await completeForRole({
      // The role resolver reads a brain MODULE, never this file's raw sqlite handle.
      brain,
      task: 'voice-feedback',
      messages,
      maxTokens,
    });
    seam.model = typeof result?.model === 'string' && result.model ? result.model : null;
    return result?.content || '';
  };
  seam.model = null;
  return seam;
}

/**
 * Ask the extractor what the owner said about the draft. A malformed or failed reply is the
 * EMPTY extraction plus `llm_error: true` — never a guess, and never a partial write.
 *
 * @param {object} exchange one {@link selectExchanges} item
 * @param {{complete?:Function}} deps the LLM seam
 * @returns {Promise<{rules:Array<object>, rewrites:Array<object>, llm_error:boolean}>}
 */
async function extractFeedback(exchange, { complete } = {}) {
  if (typeof complete !== 'function') return { rules: [], rewrites: [], llm_error: true };
  let reply = '';
  try {
    reply = await complete(feedbackMessages(exchange), { maxTokens: EXTRACT_MAX_TOKENS });
  } catch {
    return { rules: [], rewrites: [], llm_error: true }; // REPORT: a transport failure is counted, never retried into a write
  }
  const parsed = parseFirstJsonObject(reply);
  if (!parsed) return { rules: [], rewrites: [], llm_error: true };
  const rules = Array.isArray(parsed.rules) ? parsed.rules.filter((rule) => rule && typeof rule === 'object') : [];
  const rewrites = Array.isArray(parsed.rewrites)
    ? parsed.rewrites.filter((rewrite) => rewrite && typeof rewrite === 'object')
    : [];
  return { rules, rewrites, llm_error: false };
}

// --- storage (verification over trust) -------------------------------------------------------

// An avoid phrase survives only when it is verbatim (case-insensitive) inside the agent's draft and
// 2..60 chars: the draft is the only text that can carry a rejected phrase.
function verifiedAvoid(list, draftText) {
  const haystack = String(draftText ?? '').toLowerCase();
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const phrase = String(entry ?? '').trim();
    if (phrase.length < AVOID_MIN_CHARS || phrase.length > AVOID_MAX_CHARS) continue;
    if (!haystack.includes(phrase.toLowerCase())) continue;
    if (out.includes(phrase)) continue;
    out.push(phrase);
  }
  return out;
}

// The evidence quotes this session already stored: same session + same quote is one rule, however
// many times the job re-reads the exchange.
function storedQuotesForSession(brainDb, sessionId) {
  const out = new Set();
  if (!brainDb || typeof brainDb.prepare !== 'function') return out;
  try {
    const rows = brainDb.prepare(
      `SELECT metadata FROM memories
        WHERE source = ? AND memory_type = ? AND json_extract(metadata, '$.session_id') = ?`,
    ).all(VOICE_SOURCE, RULE_TYPE, sessionId);
    for (const row of rows) {
      const meta = parseMetadata(row.metadata);
      const quote = normalizeWhitespace(meta.evidence_quote);
      if (quote) out.add(quote);
    }
  } catch {
    return out; // expected: a brain without the memories table (bootstrap) stores nothing to compare
  }
  return out;
}

/**
 * The writing-note store's flag, read through the ONE owner
 * (`brain/agent-memory-writing.js`) — required LAZILY inside a function so this module's load-time
 * require graph is unchanged (see DEPENDENCY NOTE below).
 */
function noteStoreOn() {
  return require('../brain/agent-memory-writing').writingRulesEnabled();
}

/**
 * Record ONE proved rule as a STATED writing NOTE — the SAME store and the SAME writer the two
 * explicit doors (`memda_writing_record {kind:'rule'}`, `memda_writing_rule {action:'set'}`) call.
 * The owner's own `evidence_quote` (already proved a substring of their turn by the caller) is turned
 * into the note's paragraph by `proveQuote`, whose proof is this session's RETAINED human prompt — the
 * same proof boundary the doors use, never weakened. The note's own key makes a repeat a no-op.
 *
 * @returns {Promise<'stored'|'duplicate'|'refused'>}
 */
async function recordRuleNote({ quote, text, avoid, exchange, brainDb }) {
  // LAZY (DEPENDENCY NOTE): ./writing-rule-tool.js does not require this module, so requiring it here
  // adds no load-time cycle.
  const ruleTool = require('./writing-rule-tool');
  const sessionId = exchange?.session_id == null ? '' : String(exchange.session_id);
  const surface = require('@memda/shared/owner-sinks').ruleSurfaceOf(exchange?.surface) || 'all';
  const found = ruleTool.proveQuote({ quote, session: sessionId, db: brainDb });
  if (!found) return 'refused';
  const written = await ruleTool.writeStatedNote({
    ...found, surface, sessionId, avoid, notes: null,
  });
  if (!written || written.ok !== true) return 'refused';
  return written.changed === false ? 'duplicate' : 'stored';
}

/**
 * Store what the extractor found, after the OWNER'S BYTES verify it. Never the other way round:
 * a rule needs a `>= 8`-char `evidence_quote` that is a verbatim substring of the owner's turn (an
 * `avoid` that is not in the draft is dropped, and the row is then a note, never a violation); a
 * rewrite needs BOTH sides to be substrings. Unverified items are counted, never stored.
 *
 * With `MEMDA_WRITING_RULES` ON (the default) a proved rule becomes a STATED writing NOTE
 * (`recordRuleNote`), because the pack and the check read notes with the flag on — a legacy
 * `writing_rule` row would be written and then never served. Flag off: the legacy row, byte
 * for byte. Either way this function is now ASYNC (the note store's write door is).
 *
 * @param {object} brainDb the brain handle (the caller's)
 * @param {object} exchange the exchange the extraction came from
 * @param {{rules?:Array<object>, rewrites?:Array<object>, llm_error?:boolean}} extracted
 * @param {{recordEditPair?:Function}} deps the pair store's one write door (writing-pairs.js owns it)
 * @returns {Promise<{rules:number, rules_unproved:number, rewrites:number, rewrites_unverified:number, llm_error:number}>}
 */
async function storeFeedback(brainDb, exchange, extracted, { recordEditPair } = {}) {
  const out = {
    rules: 0, rules_unproved: 0, rewrites: 0, rewrites_unverified: 0, llm_error: extracted?.llm_error ? 1 : 0,
  };
  const source = extracted && typeof extracted === 'object' ? extracted : {};
  const feedbackText = String(exchange?.feedback_text ?? '');
  const draftText = String(exchange?.draft_text ?? '');
  const feedbackNorm = normalizeWhitespace(feedbackText);
  const sessionId = exchange?.session_id == null ? null : String(exchange.session_id);
  const noteStore = noteStoreOn();
  const known = noteStore ? null : storedQuotesForSession(brainDb, sessionId);

  for (const rule of Array.isArray(source.rules) ? source.rules : []) {
    const quote = normalizeWhitespace(rule.evidence_quote);
    const text = String(rule.text ?? '').trim();
    if (!text || quote.length < MIN_EVIDENCE_CHARS || !feedbackNorm.includes(quote)) {
      out.rules_unproved += 1;
      continue;
    }
    if (noteStore) {
      // The owner's `avoid` rides the note. Two filters, both the owner's data: a phrase must be in the
      // draft the owner objected to (as before, `verifiedAvoid`), and the note store then keeps only
      // the phrases the owner's own paragraph contains (reported as `avoid_dropped`).
      let outcome = 'refused';
      try {
        outcome = await recordRuleNote({ quote, text, avoid: verifiedAvoid(rule.avoid, draftText), exchange, brainDb });
      } catch (err) {
        // REPORT: a throwing write is a refusal for THIS rule, never a failure of the whole pass.
        console.warn(`[voice-feedback] rule note write failed: ${err && err.message ? err.message : err}`);
        outcome = 'refused';
      }
      if (outcome === 'stored') out.rules += 1;
      else if (outcome === 'refused') out.rules_unproved += 1;
      // 'duplicate' is the same rule the store already holds: neither counted nor refused.
      continue;
    }
    if (known.has(quote)) continue; // same session + same quote: already stored
    const avoid = verifiedAvoid(rule.avoid, draftText);
    await writeMemoryRow({
      source: VOICE_SOURCE,
      direction: 'outbound',
      memory_type: RULE_TYPE,
      content: text,
      timestamp: new Date().toISOString(),
      source_id: voiceRuleSourceId(text),
      metadata: JSON.stringify({
        kind: 'dont',
        avoid,
        origin: 'draft_feedback',
        evidence_quote: quote,
        session_id: sessionId,
        evidence_ref: `ctm:${exchange?.session_id}`, // a ctm: ref is a SESSION scope (writing-pack.js normalizeEvidenceRef)
        revoked_at: null,
      }),
    });
    known.add(quote);
    out.rules += 1;
  }

  for (const rewrite of Array.isArray(source.rewrites) ? source.rewrites : []) {
    const span = String(rewrite.draft_span ?? '');
    const ownerText = String(rewrite.owner_text ?? '');
    if (!span || !ownerText || !draftText.includes(span) || !feedbackText.includes(ownerText)) {
      out.rewrites_unverified += 1;
      continue;
    }
    if (typeof recordEditPair !== 'function') {
      out.rewrites_unverified += 1; // REPORT: no pair door was injected -> nothing is written on its behalf
      continue;
    }
    const written = await recordEditPair({
      register: pairRegisterForSurface(exchange?.surface),
      before: span,
      after: ownerText,
      origin: 'correction',
      ref: `ctm:${exchange?.feedback_item_id}`,
      brainDb,
    });
    if (written && written.ok && !written.duplicate) out.rewrites += 1;
    else if (!written || !written.ok) out.rewrites_unverified += 1;
    // A duplicate is the same pair the store already holds: stored, so neither counted nor refused.
  }

  return out;
}

// --- Doc snapshots -> edit pairs -----------------------------------------------------

function splitParagraphs(text) {
  return String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
}

// The anchor pass: paragraphs that are byte-identical are anchors and never produce a pair.
function anchorParagraphs(before, after) {
  const taken = new Set();
  const anchored = new Set();
  for (let i = 0; i < before.length; i += 1) {
    for (let j = 0; j < after.length; j += 1) {
      if (taken.has(j)) continue;
      if (after[j] !== before[i]) continue;
      taken.add(j);
      anchored.add(i);
      break;
    }
  }
  return { taken, anchored };
}

/**
 * Align two paragraph lists — exact-equal paragraphs are anchors, then every remaining `before`
 * paragraph takes the unmatched `after` paragraph with the highest token Jaccard. Only a real edit
 * (overlap in the real-pair band) is returned.
 */
function alignParagraphs(beforeParas, afterParas) {
  const { taken, anchored } = anchorParagraphs(beforeParas, afterParas);
  const pairs = [];
  const skipped = (paragraph) => containsPii(paragraph) || paragraph.length > EDIT_PAIR_MAX_CHARS;
  for (let i = 0; i < beforeParas.length; i += 1) {
    if (anchored.has(i)) continue;
    let best = null;
    for (let j = 0; j < afterParas.length; j += 1) {
      if (taken.has(j)) continue;
      const score = tokenJaccard(tokensOf(beforeParas[i]), tokensOf(afterParas[j]));
      if (!best || score > best.score) best = { index: j, score };
    }
    if (!best || best.score < EDIT_PAIR_MIN_OVERLAP || best.score >= EDIT_PAIR_MAX_OVERLAP) continue;
    const left = beforeParas[i];
    const right = afterParas[best.index];
    if (skipped(left) || skipped(right)) continue; // personal data or a runaway paragraph is never a pair
    taken.add(best.index);
    pairs.push({ before: left, after: right, overlap: best.score });
  }
  return pairs;
}

/**
 * The owner's edits inside a Doc. CTM's `agent_doc_snapshots` holds the text an agent
 * wrote or read back per document id; two consecutive snapshots of one document with no agent WRITE
 * between them differ only because someone else — the owner — changed the document. Changed
 * paragraphs in the real-pair band become `edit` pairs.
 *
 * @param {{ctmDb?:object, brainDb?:object, sinceMs?:number, recordEditPair?:Function}} args
 * @returns {{pairs:number, documents?:number, skipped?:string}}
 */
async function docEditPairs({ ctmDb, brainDb, sinceMs = 0, recordEditPair } = {}) {
  if (!ctmDb || typeof ctmDb.prepare !== 'function') return { pairs: 0, skipped: 'no_ctm' };
  let rows = [];
  try {
    rows = ctmDb.prepare(
      `SELECT source_path, call_key, session_id, doc_id, kind, text, at_ms FROM agent_doc_snapshots
        WHERE at_ms >= ? ORDER BY doc_id ASC, at_ms ASC, call_key ASC LIMIT ?`,
    ).all(Number(sinceMs) || 0, DOC_ROW_LIMIT);
  } catch {
    // expected: the snapshots table is absent on this CTM store -> nothing to diff, reported as a gap
    return { pairs: 0, skipped: 'no_snapshots' };
  }
  if (typeof recordEditPair !== 'function') return { pairs: 0, skipped: 'no_pair_door' };

  const scopes = ownerProseScopes(ctmDb, sinceMs);
  const byDoc = new Map();
  for (const row of rows) {
    const key = String(row.doc_id);
    if (!byDoc.has(key)) byDoc.set(key, []);
    byDoc.get(key).push(row);
  }

  let pairs = 0;
  let documents = 0;
  for (const [docId, snapshots] of byDoc) {
    let touched = false;
    for (let index = 1; index < snapshots.length; index += 1) {
      const previous = snapshots[index - 1];
      const current = snapshots[index];
      if (String(current.kind) !== 'read') continue;
      // Both ends must be owner-prose sessions, and no agent WRITE may sit between them: a write
      // between two snapshots makes the difference the AGENT'S edit, not the owner's.
      if (!scopes.has(String(previous.session_id)) || !scopes.has(String(current.session_id))) continue;
      if (snapshots.slice(0, index).some((row) => String(row.kind) === 'write'
        && Number(row.at_ms) > Number(previous.at_ms) && Number(row.at_ms) < Number(current.at_ms))) continue;
      const beforeText = String(previous.text ?? '');
      const afterText = String(current.text ?? '');
      if (beforeText === afterText) continue;
      for (const aligned of alignParagraphs(splitParagraphs(beforeText), splitParagraphs(afterText))) {
        const written = await recordEditPair({
          register: 'document',
          before: aligned.before,
          after: aligned.after,
          origin: 'edit',
          ref: `doc:${docId}:${current.call_key}`,
          brainDb,
        });
        if (written && written.ok && !written.duplicate) pairs += 1;
        touched = true;
      }
    }
    if (touched) documents += 1;
  }
  return { pairs, documents };
}

// --- checkpoint + job ---------------------------------------------------------------

/** The run's `sinceMs`: the last completed run, or one window back on a fresh install. */
function readCheckpoint({ nowMs = Date.now(), windowMs = DEFAULT_WINDOW_MS } = {}) {
  let stored = null;
  try {
    stored = brain.getKv(CHECKPOINT_KEY);
  } catch {
    stored = null; // expected: a brain without kv_store (bootstrap) has no checkpoint yet
  }
  const value = Number(stored);
  return Number.isFinite(value) && value > 0 ? value : Number(nowMs) - Number(windowMs);
}

/** Stamp the checkpoint after a completed run (a write that fails is logged, never fatal). */
function writeCheckpoint(atMs) {
  try {
    brain.setKv(CHECKPOINT_KEY, String(Number(atMs)));
  } catch (err) {
    console.warn(`[voice-feedback] checkpoint write failed: ${err && err.message ? err.message : err}`);
  }
}

/**
 * One run of the daily job. Opens CTM's store read-only (exactly as bin/accepted-finals-scan.js
 * does), reads the owner-prose exchanges, asks the extractor about the first {@link MAX_LLM_CALLS} of
 * them, stores what the owner's own bytes verify, diffs the Doc snapshots, and — when the caller wired
 * it — runs the accepted-finals scan that used to be CLI-only. The CTM handle is closed in `finally`.
 *
 * @param {{nowMs?:number, log?:object, deps?:object}} args `deps` is the test seam:
 *   `{ openCtmDb, brainDb, complete, recordEditPair, scanAcceptedFinals }`.
 */
async function runVoiceFeedbackJob({ nowMs = Date.now(), log = console, deps = {} } = {}) {
  const out = {
    exchanges: 0, rules: 0, rules_unproved: 0, rewrites: 0, rewrites_unverified: 0, llm_error: 0,
    doc: null, accepted_finals: null, skipped: null,
  };
  let brainDb = deps.brainDb || null;
  if (!brainDb) {
    try {
      brainDb = brain.ensureDb();
    } catch {
      brainDb = null; // expected: no brain on this host -> the job reports it instead of throwing
    }
  }
  if (!brainDb) return { ...out, skipped: 'no_brain' };

  const openCtm = deps.openCtmDb || (() => ctmSessionContext.openCtmDb({
    dbPath: ctmSessionContext.resolveCtmDbPath(), readonly: true,
  }));
  let ctm = null;
  try {
    ctm = openCtm();
  } catch {
    ctm = null; // REPORT: no CTM store here -> the counts below stay zero and the reason is returned
  }
  const ctmDb = ctm && ctm.db ? ctm.db : null;
  if (!ctmDb) return { ...out, skipped: 'no_ctm' };

  try {
    const sinceMs = Number.isFinite(Number(deps.sinceMs)) ? Number(deps.sinceMs) : readCheckpoint({ nowMs });
    const complete = deps.complete || defaultComplete({ brainDb });
    const exchanges = selectExchanges(ctmDb, { sinceMs, limit: EXCHANGE_LIMIT });
    out.exchanges = exchanges.length;
    for (const exchange of exchanges.slice(0, MAX_LLM_CALLS)) {
      const extracted = await extractFeedback(exchange, { complete });
      const stored = await storeFeedback(brainDb, exchange, extracted, { recordEditPair: deps.recordEditPair });
      out.rules += stored.rules;
      out.rules_unproved += stored.rules_unproved;
      out.rewrites += stored.rewrites;
      out.rewrites_unverified += stored.rewrites_unverified;
      out.llm_error += stored.llm_error;
    }
    out.doc = await docEditPairs({ ctmDb, brainDb, sinceMs, recordEditPair: deps.recordEditPair });
    if (typeof deps.scanAcceptedFinals === 'function') {
      out.accepted_finals = await deps.scanAcceptedFinals({ brainDb, ctmDb, nowMs });
    }
    // A run that hit the LLM cap advances only past what it processed, so the rest is read next run.
    const processed = exchanges.slice(0, MAX_LLM_CALLS);
    const capped = exchanges.length > processed.length && Number.isFinite(Number(processed.at(-1)?.at_ms));
    writeCheckpoint(capped ? Number(processed.at(-1).at_ms) + 1 : nowMs);
    log.log(`[memda] Voice feedback: ${out.exchanges} exchange(s), ${out.rules} rule(s), `
      + `${out.rewrites} rewrite pair(s), ${out.doc?.pairs ?? 0} doc edit pair(s)`);
    return out;
  } finally {
    try {
      if (ctm && typeof ctm.close === 'function') ctm.close();
    } catch {
      /* expected: a handle that never opened (CTM store absent) has nothing to release */
    }
  }
}

module.exports = {
  FEEDBACK_SYSTEM_PROMPT,
  CHECKPOINT_KEY,
  DEFAULT_WINDOW_MS,
  SESSION_WINDOW_MS,
  EXCHANGE_LIMIT,
  MAX_LLM_CALLS,
  EXTRACT_MAX_TOKENS,
  MIN_DRAFT_CHARS,
  MAX_FEEDBACK_CHARS,
  EDIT_PAIR_MIN_OVERLAP,
  EDIT_PAIR_MAX_OVERLAP,
  EDIT_PAIR_MAX_CHARS,
  VOICE_SOURCE,
  RULE_TYPE,
  voiceRuleSourceId,
  selectExchanges,
  extractFeedback,
  storeFeedback,
  docEditPairs,
  alignParagraphs,
  readCheckpoint,
  writeCheckpoint,
  defaultComplete,
  runVoiceFeedbackJob,
};
