'use strict';

const { textOf } = require('./content-text');

// Incident fix: two prior unanswered human prompts (a cancelled run followed
// directly by the next ask, with no assistant reply in between) used to reach
// mergeContent() in turn-context.js as consecutive same-role messages and get
// glued into one "<old task>\n\n<new question>" message — the model then
// executed the old task instead of answering the new question. Inserting
// this marker BEFORE any merge pass runs (pairToolTrail/enforceToolAdjacency)
// keeps every human prompt as its own message: the merge passes only ever
// see alternating user/assistant roles at this junction, so they have
// nothing to concatenate. A human prompt must never be concatenated into
// another human prompt's message. "Human prompt" means text/image/document/
// audio content — not a message that carries only tool_result blocks (the
// Anthropic tool-result reply to an assistant's tool_use). Must run before
// the first pairToolTrail() call on raw context.

const HUMAN_PROMPT_BLOCK_TYPES = new Set(['text', 'image', 'image_url', 'document', 'audio']);

function isHumanPromptContent(content) {
  if (typeof content === 'string') return content.length > 0;
  if (Array.isArray(content)) return content.some((block) => block && HUMAN_PROMPT_BLOCK_TYPES.has(block.type));
  return false;
}

function isHumanPromptMessage(message) {
  return !!(message && message.role === 'user' && isHumanPromptContent(message.content));
}

const UNANSWERED_TURN_MARKER = '[No response was recorded for the previous request — it did not complete (cancelled or failed). Treat it as closed; do not resume or act on it unless the user asks again.]';

function unansweredTurnMarkerMessage() {
  return { role: 'assistant', content: UNANSWERED_TURN_MARKER, synthetic: true };
}

// Walks a message list once and inserts the marker between any two adjacent
// user messages that are BOTH human prompts (e.g. two unanswered turns in a
// row).
function insertUnansweredTurnMarkers(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return messages || [];
  const out = [];
  for (const message of messages) {
    const prev = out[out.length - 1];
    if (prev && message && prev.role === 'user' && message.role === 'user'
      && isHumanPromptMessage(prev) && isHumanPromptMessage(message)) {
      out.push(unansweredTurnMarkerMessage());
    }
    out.push(message);
  }
  return out;
}

// Drops a trailing seed message that is the same human prompt as the one
// about to be appended for the current turn (e.g. a client-supplied context
// list that already includes the in-flight prompt as its own tail).
function dropDuplicateCurrentTurns(messages, promptText) {
  if (!promptText) return messages;
  const out = messages.slice();
  const last = out[out.length - 1];
  if (last && last.role === 'user' && textOf(last.content) === promptText) out.pop();
  return out;
}

module.exports = {
  HUMAN_PROMPT_BLOCK_TYPES,
  isHumanPromptContent,
  isHumanPromptMessage,
  UNANSWERED_TURN_MARKER,
  unansweredTurnMarkerMessage,
  insertUnansweredTurnMarkers,
  dropDuplicateCurrentTurns,
};
