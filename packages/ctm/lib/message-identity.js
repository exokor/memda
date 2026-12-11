'use strict';

// Canonical, stable per-message identity for the conversation log.
//
// The server merge (conversation-tail-merge.js) already collapses the two
// delivery-path copies of one turn (durable rows + live stream tail) into a
// single message, using a 3-tier heuristic (parentUuid / timestamp / content).
// This module produces ONE deterministic `id` for that final message so the
// CLIENT can dedup and apply append/replace-by-id instead of re-deriving the
// same heuristics a second time (_parentUuidSeen / _messageFingerprintSeen).
//
// Design rules:
// - The id must stay STABLE while a streaming turn's text grows (so the client
//   replaces in place) — hence it keys off uuid/parentUuid, never the live text,
//   when those are present.
// - The id must MATCH across the row-store copy and the stream-ring copy of one
//   turn — hence text is dedup-normalized (image tokens stripped) before hashing,
//   mirroring conversation-tail-merge.dedupText.
// - tool_call and tool_result share a callId but are distinct messages — hence
//   the structured kind is part of the id.

const crypto = require('crypto');
const { timestampValue } = require('./conversation-tail-merge');

// `[Image #N]` placeholder tokens — mirror conversation-tail-merge.dedupText so a
// turn's two copies (richer row-store label vs raw stream-ring prompt) hash alike.
const IMAGE_TOKEN_RE = /\[Image #\d+\]/gi;

// The weak tier hashes only this many chars of the normalized text. It MUST stay
// below the live stream's text cap (session-stream.js MAX_TEXT_LEN = 50KB): a live
// event truncates long prompts to 50KB + `...truncated(...)` while the durable row
// keeps the full text, so hashing only a sub-50KB prefix makes the two copies of a
// giant prompt converge to one id. 32KB is well under 50KB and above any realistic
// prompt, so for normal messages the cap is a no-op (id unchanged).
const WEAK_HASH_TEXT_CAP = 32 * 1024;

function dedupText(text) {
  return String(text || '')
    .replace(IMAGE_TOKEN_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textHash(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

// Text from either a durable message ({text}) or a live stream event ({data:{text}}).
function messageText(message) {
  return String(
    message?.text ?? message?.content ?? message?.message ?? message?.data?.text ?? ''
  ).trim();
}

// Derive the canonical id for a single message. Works on BOTH shapes — a durable
// message ({role, parentUuid, text}) and a live stream event ({role, data:{parentUuid,
// text}}) — so the same turn hashes to one id across the durable and live paths.
// Returns '' for a message with no role or no text (callers stamp a positional fallback).
function messageStableId(message) {
  const role = String(message?.role || '').trim();
  const text = messageText(message);
  if (!role || !text) return '';

  const kind = String(message?.metadata?.kind || message?.data?.metadata?.kind || '').trim();
  if (kind) {
    // Structured rows never carry uuid/parentUuid (structured-capture contract).
    // A callId pairs a tool_call with its tool_result but does not identify the
    // message — the kind does. Without a callId, fall back to the row's content.
    const callId = String(message?.metadata?.callId || message?.data?.metadata?.callId || '').trim();
    return `s:${kind}:${callId || textHash(dedupText(text))}`;
  }

  // parentUuid FIRST (before uuid): it is the only identity key the live stream
  // event carries (data.parentUuid) AND the durable row keeps, so it is the one
  // that survives the live↔durable boundary. The row store does not persist the
  // message's own uuid, so preferring uuid here would split a turn's two copies.
  const parentUuid = String(
    message?.parentUuid || message?.data?.parentUuid || message?.metadata?.parentUuid || ''
  ).trim();
  if (parentUuid) return `p:${role}:${parentUuid}`;

  const uuid = String(message?.uuid || '').trim();
  if (uuid) return `u:${role}:${uuid}`;

  // No stable provider id (Codex / Memda / resume-rewritten). Key off the
  // normalized text + normalized timestamp — the same signals the merge's weak
  // tiers use, so two copies that survived the merge hash identically here.
  const ts = timestampValue(message?.timestamp);
  const norm = dedupText(text);
  const capped = norm.length > WEAK_HASH_TEXT_CAP ? norm.slice(0, WEAK_HASH_TEXT_CAP) : norm;
  return `w:${role}:${ts}:${textHash(capped)}`;
}

// Stamp a unique, deterministic `id` on every message in a list. Two messages
// that derive the same base id (e.g. two identical structured rows at the same
// timestamp) are disambiguated by appended occurrence count, stable by order.
// Returns NEW message objects; the input list is not mutated.
function assignStableIds(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const counts = new Map();
  return list.map((message, index) => {
    let base = messageStableId(message);
    if (!base) base = `x:${index}`; // positional fallback for role/text-less rows
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    const id = n === 0 ? base : `${base}#${n}`;
    return { ...message, id };
  });
}

module.exports = {
  messageStableId,
  assignStableIds,
  dedupText,
};
