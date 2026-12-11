'use strict';

// Manual `/compact` for Memda chat.
//
// Forces the SAME compaction mechanism the chat loop runs automatically
// (chat.js: shouldCompact -> compactMessages -> brain.upsertSession(compacted_messages)),
// just user-triggered and independent of the 75% threshold. Manual and auto thus
// converge on one implementation — the Codex model, where `/compact` is the auto
// machinery on demand, not a separate hack.
//
// Durable by construction: only the compaction summary and fixed token/turn
// counters are stored. Provider replay messages remain active-turn memory only.

const { compactMessages } = require('../context/compactor');
const { estimateMessagesTokens } = require('../context/token-counter');

// Mirror compactor's KEEP_RECENT_MESSAGES — below this there is nothing to fold
// into a summary, so compaction would be a no-op.
const MIN_MESSAGES_TO_COMPACT = 5;

async function forceCompactChatSession({ brain, sessionId, channel, provider, model, maxMessages = 1000 } = {}) {
  if (!brain || typeof brain.listChatMessages !== 'function' || typeof brain.upsertSession !== 'function') {
    return { compacted: false, reason: 'brain_unavailable' };
  }
  const sid = String(sessionId || '').trim();
  if (!sid) return { compacted: false, reason: 'no_session' };
  if (!provider || typeof provider.chat !== 'function') {
    return { compacted: false, reason: 'no_provider' };
  }

  // Resolve the session's channel so the durable upsert lands on the same row.
  const existing = typeof brain.getSession === 'function' ? await brain.getSession(sid) : null;
  const resolvedChannel = channel || (existing && existing.channel) || 'ctm';

  // Compact the full stored conversation (not just the last 4) so a manual
  // /compact actually folds the accumulated context into the summary.
  const rows = await brain.listChatMessages({ session_id: sid, limit: maxMessages }) || [];
  const messages = rows.map((m) => ({ role: m.role, content: m.content }));
  if (messages.length < MIN_MESSAGES_TO_COMPACT) {
    return { compacted: false, reason: 'too_short', messagesBefore: messages.length };
  }

  const result = await compactMessages(messages, provider, model ? { model } : {});
  const compacted = Array.isArray(result.messages) ? result.messages : messages;
  // compactMessages only no-ops (summary null) at <= KEEP_RECENT, already excluded;
  // guard anyway so we never persist a non-compaction as if it compacted.
  if (!result.summary || compacted.length >= messages.length) {
    return { compacted: false, reason: 'nothing_to_summarize', messagesBefore: messages.length };
  }

  const tokenEstimate = estimateMessagesTokens(compacted);
  const canonicalSession = typeof brain.getConversationProjection === 'function'
    ? await brain.getConversationProjection(sid)
    : null;
  const contextGeneration = canonicalSession
    && typeof brain.appendConversationContextGeneration === 'function'
    ? await brain.appendConversationContextGeneration({
      session_id: sid,
      reason: 'manual',
      summary: result.summary,
      token_count: tokenEstimate,
    })
    : null;

  await brain.upsertSession({
    id: sid,
    channel: resolvedChannel,
    summary: String(result.summary).slice(0, 500),
    turn_count: existing && existing.turn_count ? existing.turn_count : 0,
    token_estimate: tokenEstimate,
  });

  return {
    compacted: true,
    reason: 'ok',
    messagesBefore: messages.length,
    messagesAfter: compacted.length,
    tokensBefore: result.tokensBeforeCompaction,
    tokensAfter: result.tokensAfterCompaction,
    summary: result.summary,
    contextGeneration: contextGeneration ? contextGeneration.generation : null,
  };
}

module.exports = { forceCompactChatSession, MIN_MESSAGES_TO_COMPACT };
