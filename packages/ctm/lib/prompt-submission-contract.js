'use strict';

const TERMINAL_STATUS_MAP = Object.freeze({
  received: Object.freeze({ status: 'accepted' }),
  typed_to_pty: Object.freeze({ status: 'accepted' }),
  observing: Object.freeze({ status: 'accepted' }),
  // A program LANE's brief rides the
  // launch argv, so its row is written `launched_with_prompt` — sent at launch, awaiting the transcript.
  // NON-final and deliberately mapped like the other pre-acknowledgement states (`accepted`): the row is
  // not accepted (its `accepted_at` stays NULL) until lib/program/lane-brief-ack.js sees the brief as a
  // user turn and moves it to `durable_user_message_seen`. Without this entry the shared projection
  // answers `needs_attention/unknown_status` for a brief that is simply still being confirmed.
  launched_with_prompt: Object.freeze({ status: 'accepted', signal: 'launch_argv' }),
  durable_user_message_seen: Object.freeze({ status: 'sent', signal: 'durable_row' }),
  response_started: Object.freeze({ status: 'sent', signal: 'busy_status' }),
  accepted_by_terminal: Object.freeze({ status: 'sent', signal: 'marker' }),
  queued_by_agent: Object.freeze({ status: 'sent', signal: 'agent_queue' }),
  needs_attention: Object.freeze({ status: 'needs_attention' }),
  blocked: Object.freeze({ status: 'blocked' }),
  failed: Object.freeze({ status: 'failed' }),
});
const SUBMISSION_SOURCES = new Set([
  'agent-session',
  // The box-session composer bar (public/js/terminal/box-composer.js
  // SOURCE) submits with {source:'box-composer'}; without this entry every one of its prompts normalizes
  // to 'unknown' (server/parts/41-read-stored.js counts it under that bucket).
  'box-composer',
  'command',
  'http',
  'prompts-tab',
  'queue-panel',
  'review',
  'skill',
  'unknown',
]);
// The closed vocabulary of recovery actions a
// client may offer next to a status frame. It is additive to the historical
// `retryable` boolean, which stays exactly as it was (including its legacy
// `retryable: true` => `retry` meaning).
const RECOVERY_ACTIONS = new Set(['retry', 'resend', 'review', 'none']);

function normalizeSubmissionSource(source) {
  const clean = String(source || '').trim().toLowerCase();
  return SUBMISSION_SOURCES.has(clean) ? clean : 'unknown';
}

// Missing or unrecognized -> 'none' ("nothing for you to do"), except the
// historical `retryable: true` verdict, which has always meant "resending the
// same text can succeed once the condition clears" -> 'retry'. A value is never
// invented from a code or a message string.
function normalizeRecoveryAction(value, retryable) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (RECOVERY_ACTIONS.has(clean)) return clean;
  return retryable === true ? 'retry' : 'none';
}

function publicSubmissionStatus(remoteStatus, result = {}) {
  const knownStatus = Object.prototype.hasOwnProperty.call(TERMINAL_STATUS_MAP, String(remoteStatus || ''));
  const mapped = knownStatus ? TERMINAL_STATUS_MAP[String(remoteStatus || '')] : { status: 'needs_attention' };
  return {
    status: mapped.status,
    signal: mapped.signal || '',
    reason: String(result.reason || (knownStatus ? '' : 'unknown_status')),
    message: String(result.message || ''),
    source: String(result.source || ''),
    // Whether retrying the SAME admitted request can succeed once the condition clears
    // (agent busy, another prompt in flight, session still restoring) versus
    // needing the user to act first (answer an approval, revive the session).
    // Carried here so EVERY status frame agrees — the direct WS reply and the
    // broadcast both reach the client and the later one overwrites the record.
    retryable: result.retryable === true,
    // Additive recovery verdict, same reasoning as `retryable`: the direct reply,
    // the broadcast, the persisted result and the stored projection all run
    // through this one function so they cannot disagree.
    recoveryAction: normalizeRecoveryAction(result.recoveryAction, result.retryable === true),
  };
}

function runtimeResultForSubmissionStatus(status) {
  if (status === 'sent') return 'delivered';
  if (status === 'needs_attention') return 'deferred';
  if (status === 'blocked' || status === 'failed') return 'rejected';
  return '';
}

function unconfirmedRecordResult() {
  return {
    ok: false,
    status: 'blocked',
    code: 'submission_record_unconfirmed',
    retryable: false,
    message: 'CTM could not confirm a durable submission record. Terminal input was not started.',
  };
}

function isConfirmedSubmissionRecord(row, expected = {}, conflictCheck) {
  if (!row || row.message_id !== expected.messageId || typeof conflictCheck !== 'function') return false;
  return !conflictCheck(row, {
    sessionId: expected.sessionId,
    messageType: expected.messageType,
    text: expected.text,
  });
}

// A REFUSED relayed frame must echo the hub's own
// ledger ref, exactly as `_replyRelaySuperseded` already does (server/parts/36-image-delivery.js
// `_replyRelaySuperseded`, reason 'relay_superseded'). Without it the hub's input ledger can never free
// that seq (lib/remote-machine-link/parts/01-configure.js: the free branch is
// `frame.type === 'input-dropped' && frame.relayInput`), so `refusedKeys` never moves and the composer
// strip keeps claiming "sent N waiting keys" for bytes that were dropped on the floor. A message with no
// `relayInput` (a local page, an older hub) produces the byte-identical payload it always did.
function buildInputDroppedPayload(message = {}, reason = 'input_dropped') {
  const payload = {
    type: 'input-dropped',
    id: String(message.id || ''),
    clientMessageId: String(message.clientMessageId || ''),
    reason: String(reason || 'input_dropped'),
  };
  const relayInput = message && typeof message.relayInput === 'object' && message.relayInput
    ? message.relayInput
    : null;
  if (relayInput) {
    payload.relayInput = {
      lineage: String(relayInput.lineage || ''),
      seq: Number(relayInput.seq || 0),
    };
  }
  return payload;
}

function validateSubmission(text, options = {}) {
  const data = String(text || '').replace(/\r\n?/g, '\n');
  if (!data.trim()) return { ok: false, code: 'message_required', message: 'Prompt text is required.' };
  const maxBytes = Math.max(1024, Number(options.maxBytes) || (1024 * 1024));
  const bytes = Buffer.byteLength(data, 'utf8');
  if (bytes > maxBytes) {
    return { ok: false, code: 'prompt_too_large', message: `Prompt is ${bytes} bytes; the limit is ${maxBytes} bytes.`, bytes };
  }
  return { ok: true, data, bytes };
}

function _defaultHold(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A refused write must never be treated as
// delivered. `write()` may resolve `{ ok: false, reason }` (the normalized
// shape a caller wraps a rejected admission into); this observes that
// outcome for BOTH the text write and the Enter write, short-circuiting
// before settle/Enter so the caller's observer never schedules against a
// byte that never reached the PTY. The caller
// treats a refused TEXT write very differently from a refused ENTER write
// (the text may have already landed, so retrying would re-type on top of
// it) -- `stage` tells it which one failed.
//
// The text may be delivered as an ORDERED LIST of payload steps (`options.steps`,
// each `{ data, holdMs }`) instead of one `payload` -- a prompt that mixes text
// runs with in-place image path pastes has to be typed as discrete bracketed-paste
// writes with a settle gap after each, so the composer keeps every run in order.
// `hold` is the sleep between steps (injectable for tests). A single `payload`
// (or no steps at all) is the one-step case: exactly one text write, no hold, and
// the same bytes as before.
async function executeTerminalWriteSequence(options = {}) {
  if (typeof options.write !== 'function') throw new TypeError('write is required');
  const steps = Array.isArray(options.steps) && options.steps.length
    ? options.steps
    : [{ data: String(options.payload || ''), holdMs: 0 }];
  const hold = typeof options.hold === 'function' ? options.hold : _defaultHold;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] || {};
    const textWriteResult = await options.write(String(step.data == null ? '' : step.data));
    if (textWriteResult && textWriteResult.ok === false) {
      return { ok: false, error: 'terminal_input_refused', stage: 'text', reason: textWriteResult.reason };
    }
    const holdMs = Math.max(0, Number(step.holdMs) || 0);
    if (holdMs > 0) await hold(holdMs);
  }
  if (typeof options.onTextWritten === 'function') await options.onTextWritten();
  if (typeof options.settle === 'function') await options.settle();
  if (typeof options.isLive === 'function' && !options.isLive()) {
    return { ok: false, error: 'session_not_live_before_enter' };
  }
  if (typeof options.onBeforeEnter === 'function') await options.onBeforeEnter();
  const enterWriteResult = await options.write('\r');
  if (enterWriteResult && enterWriteResult.ok === false) {
    return { ok: false, error: 'terminal_input_refused', stage: 'enter', reason: enterWriteResult.reason };
  }
  return { ok: true };
}

function createSubmissionCounters() {
  const bySource = new Map();
  return {
    increment(source, status) {
      const cleanSource = normalizeSubmissionSource(source);
      const cleanStatus = String(status || 'accepted');
      const counters = bySource.get(cleanSource) || {
        accepted: 0,
        sent: 0,
        needs_attention: 0,
        blocked: 0,
        failed: 0,
      };
      if (Object.prototype.hasOwnProperty.call(counters, cleanStatus)) counters[cleanStatus] += 1;
      bySource.set(cleanSource, counters);
    },
    snapshot() {
      return Object.fromEntries(Array.from(bySource.entries(), ([source, counters]) => [source, { ...counters }]));
    },
    reset() {
      bySource.clear();
    },
  };
}

module.exports = {
  buildInputDroppedPayload,
  createSubmissionCounters,
  executeTerminalWriteSequence,
  isConfirmedSubmissionRecord,
  normalizeRecoveryAction,
  normalizeSubmissionSource,
  publicSubmissionStatus,
  runtimeResultForSubmissionStatus,
  unconfirmedRecordResult,
  validateSubmission,
};
