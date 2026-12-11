'use strict';

// ACCEPTED FINALS.
//
// The strongest voice evidence in the whole design is the text the owner ACTUALLY SENT after the
// assistant drafted it — the owner read a draft, edited it, and sent their version. Nothing in the
// system recorded that pair, so the pack could only ever show the model's own draft back to itself.
// This module closes the loop: it pairs an owner's sent message with the assistant draft it came
// from and stores the OWNER'S text as a `writing_exemplar` (origin 'accepted_final'), with a compact
// edit diff. The exemplar then outranks every other origin in the pack's selection.
//
// Two inputs, both INJECTED (the caller owns opening/closing; tests pass temp handles):
//   brainDb  — the brain (`memories`): owner `message_sent` / `email_sent` rows, and the
//              `writing_exemplar` rows already recorded (the dedup marker lives in their source_id).
//   ctmDb    — CTM's conversation store (`conversation_text_items_v2`): `assistant_final` drafts and
//              the `user_prompt` that produced them.
//
// No DDL, no new table, no migration. The module never touches process.env, the network or the
// filesystem — `bin/accepted-finals-scan.js` is the only place that opens anything.

const crypto = require('node:crypto');

const aiShingleIndex = require('../lib/ai-shingle-index');
const { deterministicMemoryId } = require('../brain/deterministic-id');
// The ONE authorship classifier: `message_sent` from a non-owner instruction source and
// another participant's rows are excluded here, exactly as the pack excludes them.
const { classifyAuthorship } = require('../brain/agent-memory-evidence');
const { classifyJobKind, matchVoiceCorrection, extractQuotedRewrite } = require('@memda/shared/job-kind');
// The row shape (source, memory_type, deterministic source_id) has ONE owner — the pack that reads
// these rows back — so the exemplar this module writes is byte-compatible with the pack's selector.
const writingPack = require('./writing-pack');
// The pair store's ONE write door for a real edit (`recordEditPair`). The
// module does not own a second row shape: it hands the scan's findings to that door.
const writingPairs = require('./writing-pairs');
// The one text primitive and the one flag reader live in writing-pack, so this
// module never reads process.env itself (its documented contract).
const { cleanExemplarText } = require('../lib/exemplar-text');
// The repository's ONE sentence rule (was restated here, in writing-pairs.js and note-dedupe.js)
// now lives in lib/sentence-split.js.
const { splitSentences } = require('../lib/sentence-split');

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_WINDOW_MS = 72 * HOUR_MS; // An owner reply within 72 h of the draft
const DEFAULT_THRESHOLD = 0.6; // >= 60% of the owner text's shingles must come from the draft
const DEFAULT_LIMIT = 200; // owner rows examined per run
const DRAFT_LIMIT = 2000; // owner-prose candidate drafts kept per run
const PROMPT_LIMIT = 50000; // user prompts classified per run
const MIN_OWNER_CHARS = 80; // a shorter sent message carries too little voice to be an exemplar
const MAX_DRAFT_CHARS = 4000; // shingle cost guard on a runaway assistant_final
// The AI-paste index's own shingle width, so an accepted final is measured by the same definition as the
// index it is compared against.
const SHINGLE_N = aiShingleIndex.DEFAULT_N;

// The REAL-PAIR band. An owner send that overlaps its draft below 0.3 did not
// come from that draft; one at/above 0.95 IS the draft, so the pair teaches nothing. Between the two
// the owner did the work, and that rewrite is exactly what the pairing model must learn (a real edit
// outranks every synthetic pair).
const EDIT_PAIR_MIN_OVERLAP = 0.3;
const EDIT_PAIR_MAX_OVERLAP = 0.95;
// The correction route: the owner quoted a replacement span, and the draft sentence it corrects must
// share at least this much of its (lowercase, >= 3-char) word-token set with the quote.
const CORRECTION_MIN_JACCARD = 0.2;
const CORRECTION_TOKEN_MIN_CHARS = 3;
// The sentence SPLIT is the shared rule in lib/sentence-split.js (imported above) — a split, never a
// style claim.

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

// Stored metadata is caller data: a value that is not a JSON object carries no draft_ref and no
// revoked_at, so it can neither block nor be blocked by a new exemplar.
function parseMetadata(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: a legacy/malformed metadata blob -> no draft_ref, no revoked_at
  }
}

// The exemplar text this module stores and keys on — cleaned when the exemplar filters
// are on (the flag lives in writing-pack, the module that reads these rows back), raw when they are
// off, so `MEMDA_VOICE_EXEMPLAR_FILTERS=0` restores the earlier write path byte for byte.
function exemplarContentOf(content) {
  return writingPack.exemplarFiltersOn() ? cleanExemplarText(content) : String(content ?? '');
}

// `memories.source_id` of one exemplar text — IDENTICAL to writing-pack.js' voiceSourceId (the
// recording door and this scan must agree or dedup silently breaks); asserted equal in the tests.
function exemplarSourceId(text) {
  return `writing:${sha256(text).slice(0, 24)}`;
}

// The source_ids of every exemplar already in the brain: the per-row "already scanned" marker — the
// exemplar row itself, so no cursor table and no DDL are needed.
function knownExemplarSourceIds(brainDb) {
  try {
    const rows = brainDb.prepare(
      `SELECT source_id FROM memories
        WHERE source = ? AND memory_type = ? AND source_id IS NOT NULL`,
    ).all(writingPack.VOICE_SOURCE, writingPack.EXEMPLAR_TYPE);
    return new Set(rows.map((row) => String(row.source_id)));
  } catch {
    return new Set(); // expected: a brain without the memories table (bootstrap) has no exemplars yet
  }
}

// Owner-sent rows inside the window, longest-lived first. Time is the row's own `timestamp` string
// (free-form ISO/RFC-2822 depending on the source channel), parsed here rather than in SQL so a
// NULL/unparseable stamp is skipped instead of silently excluded by a comparison.
//
// `selfDmChannel` (resolved by the CALLER — this module never reads env): rows whose source_channel
// matches this configured value are excluded before any other test, since they are not voice
// evidence.
function selectOwnerMessages(brainDb, { sinceMs, limit, selfDmChannel = null }) {
  let rows = [];
  try {
    rows = brainDb.prepare(
      `SELECT id, source, source_channel, memory_type, direction, content, timestamp, metadata
         FROM memories
        WHERE memory_type IN ('message_sent', 'email_sent')
          AND LENGTH(content) >= ?
        ORDER BY timestamp DESC
        LIMIT ?`,
    ).all(MIN_OWNER_CHARS, limit);
  } catch {
    return []; // expected: a brain without the memories table (bootstrap) has no sent rows
  }
  const out = [];
  for (const row of rows) {
    const at = Date.parse(String(row.timestamp || ''));
    if (!Number.isFinite(at) || at < sinceMs) continue;
    if (selfDmChannel && String(row.source_channel || '') === String(selfDmChannel)) continue;
    const { author } = classifyAuthorship(row);
    if (author !== 'owner') continue; // Another participant's words are never voice evidence
    out.push(row);
  }
  return out;
}

// The window's user prompts, newest first — the ONE prompt read the scan makes. Both routes consume
// it: the draft route classifies each prompt (only an owner-prose turn has drafts worth pairing) and
// the correction route looks for a prompt that quotes a replacement for the previous one.
function selectUserPrompts(ctmDb, { sinceMs }) {
  try {
    return ctmDb.prepare(
      `SELECT item_id, session_id, turn_id, text, created_at_ms FROM conversation_text_items_v2
        WHERE kind = 'user_prompt' AND created_at_ms >= ?
        ORDER BY created_at_ms DESC
        LIMIT ?`,
    ).all(sinceMs, PROMPT_LIMIT);
  } catch {
    return []; // expected: no CTM store on this host, or a table shape without the v2 columns
  }
}

// The candidate drafts: assistant FINALS from the window whose turn had a user_prompt the one
// classifier reads as prose the owner sends as themselves. The classification runs on the PROMPTS
// first and only owner-prose turns fetch their finals: capping the finals before classifying (the
// first cut) covered only a small window of a busy box's drafts, so most drafts were never
// candidates at all.
function selectOwnerProseDrafts(ctmDb, { sinceMs, prompts = null }) {
  let rows = [];
  try {
    const promptRows = prompts || selectUserPrompts(ctmDb, { sinceMs });
    const finalsOf = ctmDb.prepare(
      `SELECT item_id AS draft_item_id, session_id, turn_id, text AS draft_text
         FROM conversation_text_items_v2
        WHERE session_id = ? AND turn_id = ? AND kind = 'assistant_final'`,
    );
    for (const prompt of promptRows) {
      if (rows.length >= DRAFT_LIMIT) break;
      const kind = classifyJobKind(String(prompt.text || ''));
      if (kind.family !== 'prose' || kind.author !== 'owner') continue;
      for (const final of finalsOf.all(prompt.session_id, prompt.turn_id)) {
        rows.push({ ...final, prompt_text: prompt.text });
      }
    }
  } catch {
    return []; // expected: no CTM store on this host, or a table shape without the v2 columns
  }
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const key = String(row.draft_item_id);
    if (seen.has(key)) continue;
    const draftText = String(row.draft_text || '');
    if (!draftText || draftText.length > MAX_DRAFT_CHARS) continue;
    const kind = classifyJobKind(String(row.prompt_text || ''));
    if (kind.family !== 'prose' || kind.author !== 'owner') continue;
    seen.add(key);
    out.push({
      item_id: row.draft_item_id,
      session_id: row.session_id,
      turn_id: row.turn_id,
      text: draftText,
      genre: kind.genre,
      surface: kind.surface,
      venue: kind.venue,
    });
  }
  return out;
}

function shingleSet(text) {
  return new Set(aiShingleIndex.shingleHashes(text, SHINGLE_N));
}

// The overlap measure: the share of the OWNER text's shingles that also occur in the draft.
function overlapOf(ownerShingles, draftShingles) {
  if (!ownerShingles.size) return 0;
  let hit = 0;
  for (const hash of ownerShingles) if (draftShingles.has(hash)) hit += 1;
  return hit / ownerShingles.size;
}

// ---------------------------------------------------------------------------------------------
// Real edit pairs and the quoted-rewrite corrections.
// ---------------------------------------------------------------------------------------------

// The pair store's register for a CTM `surface` (the same mapping the synthetic pairs use).
function pairRegisterForSurface(surface) {
  return surface === 'doc' || surface === 'card_doc' ? 'document' : 'message';
}

// The lowercase word tokens that carry signal (the same tokenizer the shingle index uses); one- and
// two-character words ("a", "as", "of") are deliberately not evidence of a shared sentence.
// A plural `s` is folded (questions -> question) so a rewrite that keeps the noun still matches the
// draft sentence it replaced; short words ("this", "has") and `ss` endings are left alone.
function foldPlural(token) {
  return token.length > 4 && token.endsWith('s') && !token.endsWith('ss') ? token.slice(0, -1) : token;
}

function signalTokens(text) {
  const tokens = new Set();
  for (const token of aiShingleIndex.tokenize(text)) {
    if (token.length >= CORRECTION_TOKEN_MIN_CHARS) tokens.add(foldPlural(token));
  }
  return tokens;
}

function tokenJaccard(left, right) {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

// `splitSentences` is imported from lib/sentence-split.js at the top of this file.

// The prompt that preceded `prompt` in its own session: greatest created_at_ms strictly below this
// one. Null when the session has no earlier prompt in the window.
function previousPromptOf(promptsBySession, prompt) {
  const at = Number(prompt.created_at_ms);
  let previous = null;
  for (const candidate of promptsBySession.get(String(prompt.session_id)) || []) {
    const candidateAt = Number(candidate.created_at_ms);
    if (candidateAt >= at) continue;
    if (!previous || candidateAt > Number(previous.created_at_ms)) previous = candidate;
  }
  return previous;
}

/**
 * The corrections route. An owner who rejects a draft AND quotes the replacement ("I would say
 * '…' instead") has handed the pair store a REAL `before -> after` pair in one message.
 *
 * Every condition is required, so a rejection that names no replacement records nothing: the prompt
 * must match a voice-correction cue, it must carry a quoted span, the session's previous prompt must
 * be owner prose (the turn whose draft is being corrected), and the latest assistant_final posted
 * before this prompt must contain a sentence whose (>= 3-char, lowercase) word-token Jaccard against
 * the quote is at least {@link CORRECTION_MIN_JACCARD}.
 *
 * @param {{ctmDb:object, prompts:Array<object>, dryRun:boolean, out:object}} args
 */
async function scanCorrectionPairs({ ctmDb, prompts, dryRun, out }) {
  const promptsBySession = new Map();
  for (const prompt of prompts) {
    const key = String(prompt.session_id);
    if (!promptsBySession.has(key)) promptsBySession.set(key, []);
    promptsBySession.get(key).push(prompt);
  }
  let latestFinal = null;
  try {
    latestFinal = ctmDb.prepare(
      `SELECT text FROM conversation_text_items_v2
        WHERE session_id = ? AND kind = 'assistant_final' AND created_at_ms < ?
        ORDER BY created_at_ms DESC LIMIT 1`,
    );
  } catch {
    return; // expected: no CTM store on this host, or a table shape without the v2 columns
  }

  for (const prompt of prompts) {
    const text = String(prompt.text || '');
    if (!matchVoiceCorrection(text)) continue;
    const quote = extractQuotedRewrite(text);
    if (!quote) continue; // a rejection that names no replacement teaches the store nothing
    const previous = previousPromptOf(promptsBySession, prompt);
    if (!previous) continue;
    const kind = classifyJobKind(String(previous.text || ''));
    if (kind.family !== 'prose' || kind.author !== 'owner') continue; // this was not the owner's draft

    let finalRow = null;
    try {
      finalRow = latestFinal.get(String(prompt.session_id), Number(prompt.created_at_ms));
    } catch {
      finalRow = null; // expected: a CTM store whose v2 columns are absent has no draft to match
    }
    const draft = String((finalRow && finalRow.text) || '');
    if (!draft) continue;

    const quoteTokens = signalTokens(quote);
    if (!quoteTokens.size) continue;
    let best = null;
    for (const sentence of splitSentences(draft)) {
      const score = tokenJaccard(signalTokens(sentence), quoteTokens);
      if (!best || score > best.score) best = { sentence, score };
    }
    if (!best || best.score < CORRECTION_MIN_JACCARD) continue;

    if (dryRun) {
      out.correction_pairs += 1; // a dry run counts what it would write, never writes it
      continue;
    }
    const written = await writingPairs.recordEditPair({
      register: pairRegisterForSurface(kind.surface),
      before: best.sentence,
      after: quote,
      origin: 'correction',
      ref: `ctm:${prompt.item_id}`,
    });
    if (written.ok && !written.duplicate) {
      out.correction_pairs += 1;
      if (written.id) out.pair_ids.push(String(written.id)); // the backfill logs these so --revert can remove them
    }
  }
}

// The compact word-level diff summary (a summary, never the diff text): `added` counts
// the owner's words the draft did not have, `removed` the draft's words the owner dropped.
function editDiffSummary(ownerText, draftText) {
  const ownerWords = aiShingleIndex.tokenize(ownerText);
  const draftWords = aiShingleIndex.tokenize(draftText);
  const pool = new Map();
  for (const word of draftWords) pool.set(word, (pool.get(word) || 0) + 1);
  let added = 0;
  for (const word of ownerWords) {
    const left = pool.get(word) || 0;
    if (left > 0) pool.set(word, left - 1); else added += 1;
  }
  const back = new Map();
  for (const word of ownerWords) back.set(word, (back.get(word) || 0) + 1);
  let removed = 0;
  for (const word of draftWords) {
    const left = back.get(word) || 0;
    if (left > 0) back.set(word, left - 1); else removed += 1;
  }
  return { added, removed };
}

// The stored `edit_diff.overlap`, or -1 when the row carries none (a hand-written or legacy row can
// never beat a measured one).
function storedOverlap(meta) {
  const raw = meta && meta.edit_diff ? meta.edit_diff.overlap : undefined;
  if (raw === null || raw === undefined || raw === '') return -1;
  const value = Number(raw);
  return Number.isFinite(value) ? value : -1;
}

// One exemplar per assistant draft. The SAME edited draft can reach two recipients as two copies
// unrelated by text, so text similarity cannot separate them: the shared `draft_ref` provenance can.
// The best non-revoked row with this draft_ref and an overlap >= this one keeps the draft (`taken`);
// a LOWER stored overlap loses it to this one (`supersede`).
function draftRefDecision(brainDb, draftRef, overlap) {
  if (!draftRef) return { state: 'insert', id: null };
  let rows = [];
  try {
    rows = brainDb.prepare(
      `SELECT id, metadata FROM memories
        WHERE source = ? AND memory_type = ?
          AND json_extract(metadata, '$.draft_ref') = ?`,
    ).all(writingPack.VOICE_SOURCE, writingPack.EXEMPLAR_TYPE, String(draftRef));
  } catch {
    return { state: 'insert', id: null }; // expected: no memories table / no json1 here -> nothing to dedupe against
  }
  const candidate = Number.isFinite(Number(overlap)) ? Number(overlap) : -1;
  let best = null;
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (meta.revoked_at) continue; // a revoked row never blocks a new one
    const stored = storedOverlap(meta);
    if (!best || stored > best.stored) best = { stored, id: row.id };
  }
  if (!best) return { state: 'insert', id: null };
  return best.stored >= candidate ? { state: 'taken', id: best.id } : { state: 'supersede', id: best.id };
}

// Revoke a superseded exemplar by stamping `metadata.revoked_at` — an UPDATE, never a delete, so
// the row stays visible to `--revert` and to the pack's revoked-row filter.
function revokeExemplarRow(brainDb, id, revokedAt) {
  const row = brainDb.prepare('SELECT metadata FROM memories WHERE id = ?').get(String(id));
  if (!row) return false;
  const meta = { ...parseMetadata(row.metadata), revoked_at: revokedAt };
  brainDb.prepare('UPDATE memories SET metadata = ? WHERE id = ?').run(JSON.stringify(meta), String(id));
  return true;
}

// One `writing_exemplar` row, written straight through the injected handle with the SAME id rule the
// brain's own insertMemory uses (deterministicMemoryId), so a re-run on another machine converges on
// one row; INSERT OR IGNORE makes a concurrent writer a no-op rather than an error.
//
// The row's content — and therefore its deterministic source_id — is the CLEANED owner text.
// `stats` (optional) receives the two provenance counters the scan reports.
// `editDiff`, when given, is stored VERBATIM (the pooled path precomputes it off-machine).
function writeExemplar(brainDb, { ownerRow, draft, overlap, editDiff = null, stats = null }) {
  const content = exemplarContentOf(ownerRow.content);
  const draftRef = draft.item_id == null ? null : String(draft.item_id);
  if (writingPack.exemplarFiltersOn()) {
    const decision = draftRefDecision(brainDb, draftRef, overlap);
    if (decision.state === 'taken') {
      if (stats) stats.draft_ref_taken += 1;
      return null;
    }
    if (decision.state === 'supersede') {
      revokeExemplarRow(brainDb, decision.id, new Date().toISOString());
      if (stats) stats.superseded += 1;
    }
  }
  const sourceId = exemplarSourceId(content);
  const timestamp = String(ownerRow.timestamp);
  const at = Date.parse(timestamp);
  const result = brainDb.prepare(
    `INSERT OR IGNORE INTO memories
       (id, source, source_id, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    deterministicMemoryId(writingPack.VOICE_SOURCE, sourceId),
    writingPack.VOICE_SOURCE,
    sourceId,
    writingPack.EXEMPLAR_TYPE,
    'outbound',
    content,
    JSON.stringify({
      origin: 'accepted_final',
      genre: draft.genre ?? null,
      surface: draft.surface ?? null,
      venue: draft.venue ?? null,
      draft_ref: draftRef,
      session_id: draft.session_id == null ? null : String(draft.session_id),
      edit_diff: editDiff || {
        ...editDiffSummary(content, draft.text),
        overlap: Number(Number(overlap).toFixed(4)),
      },
      evidence_ref: `memory:${ownerRow.id}`,
      revoked_at: null,
    }),
    timestamp,
    Number.isFinite(at) ? at : null,
  );
  return result && result.changes ? deterministicMemoryId(writingPack.VOICE_SOURCE, sourceId) : null;
}

/**
 * Pair the owner's sent text with the assistant draft it came from and record the owner's version as
 * a gold exemplar. Pure over the two injected handles: reads both, writes only `memories`.
 *
 * @param {{brainDb?:object, ctmDb?:object, nowMs?:number, windowMs?:number, threshold?:number,
 *   limit?:number, dryRun?:boolean, selfDmChannel?:string|null}} [options]
 * @returns {{scanned:number, matched:number, recorded:string[], skipped:number,
 *   draft_ref_taken:number, superseded:number, edit_pairs:number, correction_pairs:number}}
 */
async function scanAcceptedFinals(options = {}) {
  const {
    brainDb = null,
    ctmDb = null,
    nowMs = Date.now(),
    windowMs = DEFAULT_WINDOW_MS,
    threshold = DEFAULT_THRESHOLD,
    limit = DEFAULT_LIMIT,
    dryRun = false,
    selfDmChannel = null,
  } = options;

  const out = {
    scanned: 0, matched: 0, recorded: [], skipped: 0, draft_ref_taken: 0, superseded: 0,
    edit_pairs: 0, correction_pairs: 0, pair_ids: [],
  };
  if (!brainDb || typeof brainDb.prepare !== 'function') return out;

  const sinceMs = Number(nowMs) - Number(windowMs);
  const hasCtm = Boolean(ctmDb) && typeof ctmDb.prepare === 'function';
  const ownerRows = selectOwnerMessages(brainDb, { sinceMs, limit, selfDmChannel });
  const prompts = hasCtm ? selectUserPrompts(ctmDb, { sinceMs }) : [];
  const drafts = hasCtm ? selectOwnerProseDrafts(ctmDb, { sinceMs, prompts }) : [];
  const known = knownExemplarSourceIds(brainDb);
  const min = Number(threshold);

  for (const ownerRow of ownerRows) {
    out.scanned += 1;
    // The marker, the shingles and the row all key on the CLEANED owner text.
    const content = exemplarContentOf(ownerRow.content);
    const sourceId = exemplarSourceId(content);
    if (known.has(sourceId)) {
      out.skipped += 1; // already scanned on an earlier run
      continue;
    }
    const ownerShingles = shingleSet(content);
    if (!ownerShingles.size) {
      out.skipped += 1;
      continue;
    }
    let best = null;
    for (const draft of drafts) {
      const overlap = overlapOf(ownerShingles, shingleSet(draft.text));
      if (!best || overlap > best.overlap) best = { draft, overlap };
    }
    if (!best) {
      out.skipped += 1; // nothing in this window resembles the owner text
      continue;
    }
    // A PARTIAL edit is a real pair even when it is too loose to be an exemplar — the
    // owner rewrote the draft, which is the one signal a synthetic pair can never carry.
    if (best.overlap >= EDIT_PAIR_MIN_OVERLAP && best.overlap < EDIT_PAIR_MAX_OVERLAP) {
      out.edit_pairs += 1;
      if (!dryRun) {
        const written = await writingPairs.recordEditPair({
          register: pairRegisterForSurface(best.draft.surface),
          before: best.draft.text,
          after: ownerRow.content,
          origin: 'edit',
          ref: `ctm:${best.draft.item_id}`,
          brainDb,
        });
        if (!written.ok || written.duplicate) out.edit_pairs -= 1;
        else if (written.id) out.pair_ids.push(String(written.id));
      }
    }
    if (best.overlap < min) {
      out.skipped += 1; // no draft this owner text plausibly came from
      continue;
    }
    out.matched += 1;
    if (dryRun) continue;
    const id = writeExemplar(brainDb, {
      ownerRow, draft: best.draft, overlap: best.overlap, stats: out,
    });
    known.add(sourceId);
    if (id) out.recorded.push(id);
  }

  // The corrections route reads the SAME prompt rows the draft route just classified.
  if (hasCtm && prompts.length) await scanCorrectionPairs({ ctmDb, prompts, dryRun, out });

  return out;
}

module.exports = {
  scanAcceptedFinals,
  exemplarSourceId,
  editDiffSummary,
  overlapOf,
  shingleSet,
  writeExemplar,
  draftRefDecision,
  MIN_OWNER_CHARS,
  DEFAULT_THRESHOLD,
  DEFAULT_WINDOW_MS,
  EDIT_PAIR_MIN_OVERLAP,
  EDIT_PAIR_MAX_OVERLAP,
  CORRECTION_MIN_JACCARD,
  pairRegisterForSurface,
  tokenJaccard,
};
