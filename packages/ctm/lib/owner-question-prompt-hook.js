'use strict';

// Feed the owner-question
// reminder clock from the LIVE session stream WITHOUT growing the frozen lib/session-stream.js.
//
// SessionStream is an EventEmitter and publishes every display row it accepts on its global `event`
// channel (lib/session-stream.js#_emitEvent) — `type: 'user'` for a user row, with the SAME provenance
// verdict the durable parser reached carried as `data.kind` (lib/user-row-shape.js, then
// packages/shared/conversation-provenance.js#userRowKind): `user_prompt` for an owner-typed row, `context_note`
// for every machine row (CTM's program update, an ask, or any harness delivery). the rule is
// therefore exactly "kind === 'user_prompt'", and the subscription lives HERE, beside the boot that
// builds the stream, instead of inside the frozen module.
//
// The store is injected (`getStore`) rather than required here, so this module carries no dependency on
// the programs API surface and a test drives it with a plain object. The call is ASYNC in production
// (an owner-mutation write), so a rejection is REPORTED — never propagated into the stream and never an
// unhandled rejection — a reminder-clock fault is never allowed to disturb the transcript stream.

const { ownerQuestionsEnabled } = require('./program/owner-questions');

/** The global channel `_emitEvent` publishes every accepted row on (both lanes). */
const STREAM_EVENT = 'event';

/** Only a HUMAN-provenance row is a prompt — `userRowKind('human') === 'user_prompt'`. */
function isOwnerPromptRow(evt) {
  return Boolean(evt) && evt.type === 'user' && Boolean(evt.data) && evt.data.kind === 'user_prompt';
}

/** The session the reminder row is keyed by: the CTM id when the stream knows one, else the agent id. */
function promptSessionId(evt) {
  if (!evt) return '';
  return String(evt.ctmSessionId || evt.sessionId || evt.agentSessionId || '');
}

/** REPORT: a reminder-clock fault is logged; keeps the row and the stream untouched. */
function report(context, error) {
  console.error('[owner-question-prompt-hook]', context, (error && error.message) || error);
}

/**
 * Subscribe the reminder-clock reset to a SessionStream's global `event` channel. the flag
 * (or a store that is not wired) is a plain no-op.
 * @param {import('node:events').EventEmitter} stream the SessionStream instance
 * @param {() => ({noteOwnerPrompt?:Function}|null)} getStore the live owner-question store getter
 * @returns {Function} detach (idempotent)
 */
function attachOwnerPromptHook(stream, getStore) {
  if (!stream || typeof stream.on !== 'function') return () => {};
  const handler = (evt) => {
    try {
      if (!ownerQuestionsEnabled()) return;
      if (!isOwnerPromptRow(evt)) return;
      const sessionId = promptSessionId(evt);
      if (!sessionId) return;
      const store = typeof getStore === 'function' ? getStore() : null;
      if (!store || typeof store.noteOwnerPrompt !== 'function') return;
      const at = Number(evt.timestamp);
      const result = store.noteOwnerPrompt(sessionId, Number.isFinite(at) ? at : Date.now());
      if (result && typeof result.catch === 'function') {
        result.catch((error) => report('noteOwnerPrompt rejected:', error));
      }
    } catch (error) {
      report('noteOwnerPrompt threw:', error);
    }
  };
  stream.on(STREAM_EVENT, handler);
  return () => stream.removeListener(STREAM_EVENT, handler);
}

module.exports = { attachOwnerPromptHook, isOwnerPromptRow, promptSessionId, STREAM_EVENT };
