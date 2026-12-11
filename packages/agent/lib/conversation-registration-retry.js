'use strict';

// Registering a session's canonical `conversation_sessions` row (createConversationSession/
// appendConversationTurn) happened inline in persistUserTurn, wrapped in a bare
// `catch (ledgerErr) { console.error(...) }` — a transient brain failure meant the session NEVER
// got registered, and GET /conversations/:id 404s FOREVER.
//
// This is deliberately NOT a manager/coordinator (see packages/agent/docs/architecture.md "Non-goals" —
// no manager-of-managers, no new orchestration layer above the existing skill/loop/scheduler
// flat-lookup pattern): it is a flat in-process Map + setTimeout backoff, scoped to exactly one
// job (retry a failed conversation registration), with the lazy 404 backfill in
// http/chat-api.js as the durable net if this process restarts before all retries land.

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30_000;

// sessionId -> { attempts, timer }
const _pending = new Map();
let _totalScheduled = 0;
let _totalSucceeded = 0;
let _totalGaveUp = 0;

function conversationRegistrationRetryStats() {
  return {
    pending: _pending.size,
    totalScheduled: _totalScheduled,
    totalSucceeded: _totalSucceeded,
    totalGaveUp: _totalGaveUp,
  };
}

function _resetConversationRegistrationRetryForTest() {
  for (const entry of _pending.values()) clearTimeout(entry.timer);
  _pending.clear();
  _totalScheduled = 0;
  _totalSucceeded = 0;
  _totalGaveUp = 0;
}

function _backoffDelayMs(attempt, baseDelayMs, maxDelayMs) {
  return Math.min(maxDelayMs, baseDelayMs * (2 ** Math.max(0, attempt - 1)));
}

// `register` performs one attempt at the SAME registration work persistUserTurn does
// (createConversationSession if the projection is missing, then appendConversationTurn) and must
// throw on failure / resolve on success. Never blocks the caller: this only ever runs on a
// setTimeout tick, never inline.
function scheduleConversationRegistrationRetry({
  sessionId,
  register,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  reason = '',
} = {}) {
  const id = String(sessionId || '').trim();
  if (!id || typeof register !== 'function') return;
  if (_pending.has(id)) return; // already retrying this session
  _totalScheduled += 1;
  const attempt = (retryCount) => {
    const delayMs = _backoffDelayMs(retryCount, baseDelayMs, maxDelayMs);
    const timer = setTimeout(async () => {
      try {
        await register();
        _pending.delete(id);
        _totalSucceeded += 1;
        console.error(
          `[chat] conversation registration retry SUCCEEDED session=${id} attempt=${retryCount}`,
        );
      } catch (err) {
        if (retryCount >= maxAttempts) {
          _pending.delete(id);
          _totalGaveUp += 1;
          console.error(
            `[chat] conversation registration retry EXHAUSTED session=${id} `
            + `attempts=${retryCount} lastError=${err.message} `
            + '— the lazy 404 backfill (http/chat-api.js) is now the only remaining path to registration',
          );
          return;
        }
        console.error(
          `[chat] conversation registration retry FAILED session=${id} attempt=${retryCount} `
          + `error=${err.message} — retrying in ${_backoffDelayMs(retryCount + 1, baseDelayMs, maxDelayMs)}ms`,
        );
        attempt(retryCount + 1);
      }
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    _pending.set(id, { attempts: retryCount, timer });
  };
  console.error(
    `[chat] conversation registration failed for session=${id}${reason ? ` (${reason})` : ''} `
    + '— scheduling retry with backoff',
  );
  attempt(1);
}

// The exact registration work chat.js's persistUserTurn does — createConversationSession
// (if missing) + appendConversationTurn — factored out so the FIRST attempt and every later retry
// (via scheduleConversationRegistrationRetry above) share one definition instead of a hand-copied
// duplicate that could drift out of sync. Returns the appended turn, or null if the first attempt
// failed (a retry is now scheduled; the caller must not block the turn waiting for it).
async function registerConversationTurn({
  sessionId, message, opts, readBrain, writeBrain, conversationSourcePayloadHash,
  hasAttachments, editTurn, userMessageId, userParentUuid,
}) {
  const ensure = async () => {
    if (!await readBrain('getConversationProjection', [sessionId])) {
      await writeBrain('createConversationSession', [{ id: sessionId, title: message.slice(0, 120) }]);
    }
  };
  const buildArgs = async () => {
    const parentTurn = opts.parentUuid
      ? await readBrain('resolveConversationTurnBySourceMessage', [sessionId, opts.parentUuid])
      : null;
    return {
      session_id: sessionId,
      prompt: message,
      attachments: hasAttachments ? opts.attachments : [],
      source_key: userMessageId ? `chat-message:${userMessageId}` : undefined,
      source_message_id: userMessageId || undefined,
      parent_turn_id: editTurn
        ? (editTurn.parent_turn_id || null)
        : (opts.parentUuid !== undefined ? (parentTurn ? parentTurn.id : null) : undefined),
      edit_of_turn_id: editTurn?.id || undefined,
      source_payload_hash: userMessageId
        ? conversationSourcePayloadHash('user', message, userParentUuid)
        : undefined,
    };
  };
  try {
    await ensure();
    return await writeBrain('appendConversationTurn', [await buildArgs()]);
  } catch (ledgerErr) {
    // Never let this failure be silent-and-permanent, and never block the turn: the retry only
    // ever runs on later setTimeout ticks, and http/chat-api.js's lazy 404 backfill is the
    // durable net if every retry (or the process itself) fails first.
    console.error(`[chat] Failed to append canonical conversation turn for session=${sessionId}:`, ledgerErr.message);
    scheduleConversationRegistrationRetry({
      sessionId,
      reason: ledgerErr.message,
      register: async () => { await ensure(); await writeBrain('appendConversationTurn', [await buildArgs()]); },
    });
    return null;
  }
}

module.exports = {
  scheduleConversationRegistrationRetry,
  registerConversationTurn,
  conversationRegistrationRetryStats,
  _resetConversationRegistrationRetryForTest,
};
