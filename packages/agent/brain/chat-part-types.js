'use strict';

// Durable chat_message_parts types: the WRITE allow-list in brain.insertChatMessagePart
// and the READ filters in listChatMessageParts / listChatMessagesWithParts share this one
// list, so a type can never be persisted without coming back with the history.
// slack_inbound / slack_draft: the Slack thread's inbound-message card and draft status
// strip.
// packages/shared/storage/pg-backend.js insertChatMessagePart carries the same list for pg parity.
const DURABLE_CHAT_PART_TYPES = Object.freeze([
  'assistant_progress_summary',
  'assistant_context_summary',
  'slack_inbound',
  'slack_draft',
]);
const DURABLE_CHAT_PART_SQL = DURABLE_CHAT_PART_TYPES.map((t) => `'${t}'`).join(',');

module.exports = { DURABLE_CHAT_PART_TYPES, DURABLE_CHAT_PART_SQL };
