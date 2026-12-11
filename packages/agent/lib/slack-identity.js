'use strict';

/**
 * Canonical Slack identity helpers — the single source of truth for how Memda
 * interprets Slack ids.
 *
 * Slack id namespaces (the first letter is the namespace, not the type guarantee):
 *   U, W  → user (W = enterprise/org user). A user id is NOT a conversation.
 *   D     → 1:1 direct message channel (a conversation)
 *   C     → public channel (a conversation); modern private channels can also be C
 *   G     → private channel / legacy multi-party DM (a conversation)
 *   T     → team / workspace
 *   E     → enterprise (org) grid
 *   F     → file
 *
 * Prefix alone is not authoritative (e.g. an unshared private channel keeps its
 * C prefix), so when a conversation OBJECT with is_im/is_mpim/is_channel flags is
 * available we trust the flags over the prefix.
 *
 * The crux of Memda's duplicate-reply bug: a 1:1 DM is reachable by BOTH the user
 * id (U…) and the DM channel id (D…). Treating those as different conversations
 * makes the dedup ledger claim the same message twice. `canonicalConversationId`
 * collapses a user id to its DM channel id so one conversation has exactly one id.
 */

const CONVERSATION_KINDS = new Set(['dm', 'channel', 'group', 'mpim']);

function idString(value) {
  if (value == null) return '';
  if (typeof value === 'object') {
    return String(value.id || value.channel || value.conversationId || value.channel_id || '').trim();
  }
  return String(value).trim();
}

/**
 * Classify a Slack id. Accepts a bare id string or a conversation/event object
 * (in which case is_im/is_mpim/is_channel/is_group flags take precedence).
 * Returns one of: user | dm | channel | group | mpim | team | enterprise | file | unknown.
 */
function classifySlackId(idOrObject) {
  const obj = idOrObject && typeof idOrObject === 'object' ? idOrObject : null;
  if (obj) {
    if (obj.is_im === true) return 'dm';
    if (obj.is_mpim === true) return 'mpim';
    if (obj.is_channel === true || obj.is_group === true) return 'channel';
  }
  const s = idString(idOrObject);
  if (!s) return 'unknown';
  switch (s[0].toUpperCase()) {
    case 'U':
    case 'W':
      return 'user';
    case 'D':
      return 'dm';
    case 'C':
      return 'channel';
    case 'G':
      return 'group';
    case 'T':
      return 'team';
    case 'E':
      return 'enterprise';
    case 'F':
      return 'file';
    default:
      return 'unknown';
  }
}

function isUserId(idOrObject) {
  return classifySlackId(idOrObject) === 'user';
}

function isConversationId(idOrObject) {
  return CONVERSATION_KINDS.has(classifySlackId(idOrObject));
}

/**
 * Resolve any Slack id to its canonical CONVERSATION id.
 * - Conversation ids (D…/C…/G…) pass through unchanged.
 * - A user id (U…/W…) is resolved to its 1:1 DM channel (D…) via the injected
 *   async `resolver(userId) -> channelId|null`. If the resolver can't resolve it,
 *   we fall back to the user id itself (best effort — still self-dedupes).
 * - Empty input → null.
 */
async function canonicalConversationId(idOrObject, resolver) {
  const s = idString(idOrObject);
  if (!s) return null;
  if (classifySlackId(idOrObject) !== 'user') return s;
  if (typeof resolver !== 'function') return s;
  try {
    const resolved = await resolver(s);
    return resolved ? String(resolved) : s;
  } catch {
    return s;
  }
}

/**
 * Build a canonical message key from a raw message/event. Accepts both camelCase
 * (channelId/ts/threadTs) and snake_case (channel/message_ts/thread_ts) shapes.
 * Returns { conversationId, messageId, threadId }.
 */
async function canonicalMessageKey(msg = {}, resolver) {
  const rawChannel = msg.channelId ?? msg.channel ?? msg.conversationId ?? msg.channel_id;
  const conversationId = await canonicalConversationId(rawChannel, resolver);
  const messageId = String(msg.ts ?? msg.messageId ?? msg.message_ts ?? '');
  const rawThread = msg.threadTs ?? msg.thread_ts ?? msg.threadId;
  const threadId = rawThread == null ? null : String(rawThread);
  return { conversationId, messageId, threadId };
}

module.exports = {
  classifySlackId,
  isUserId,
  isConversationId,
  canonicalConversationId,
  canonicalMessageKey,
};
