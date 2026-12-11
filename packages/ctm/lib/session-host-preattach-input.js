'use strict';
// the ONE pre-attach input queue both session-host
// processes share -- `workers/session-host-pool-process.js` (pooled) and `workers/session-host-process.js`
// (dedicated). Before this module each host carried its own copy of the same queue/drain/fail trio.
//
// The window it closes: an `input` control frame can arrive between `start` and the post-spawn writer
// creation (`attachSessionProcess` -> `createPtyInputWriter`) -- exactly the window the deferred
// restore flush posts into (`server/parts/45-restore-identity.js` `_flushDeferredRestoreInputs`).
// A frame in that window is QUEUED per session in arrival order and drained through the writer the
// instant it exists, so no keystroke is ever silently discarded and the order across the attach
// boundary holds. `lib/pty-input-writer.js` (the writer this queue feeds) declares NO byte or
// chunk-count cap of its own -- its only bound is the per-chunk EAGAIN retry ceiling (`maxRetryMs`) --
// so the queue is bounded here at 1 MiB total. Overflow is answered with a failed `input-ack`
// (code `input_queue_full`), never dropped silently.
//
// Every refusal is the same honest shape -- a failed `input-ack` naming why. The caller
// (`server/parts/32-resume-lifecycle.js` `_onHostInputAck`) turns a failed ack into an `input-dropped`
// frame plus an `input-write-failed` diagnostic. `sendFailedAck` is the ONE injected side effect:
// the module is otherwise pure (no timers, no sleeps, no retry loops, no fs/net).
const { normalizeInputEpoch, inputEpochFields } = require('./pty-input-writer');

const PRE_ATTACH_INPUT_MAX_BYTES = 1024 * 1024;

// The one shape of "this frame cannot be written". `inputEpochFields` normalizes the epoch itself, so
// a raw or already-normalized epoch produces the same wire frame.
function buildFailedInputAck(sessionId, inputSeq, code, inputEpoch) {
  return { type: 'input-ack', sessionId, inputSeq, bytes: 0, outcome: 'failed', code, ...inputEpochFields(inputEpoch), ms: 0 };
}

function createPreAttachInputQueue({ maxBytes = PRE_ATTACH_INPUT_MAX_BYTES, sendFailedAck } = {}) {
  let pending = [];
  let pendingBytes = 0;
  return {
    // Hold one frame, or refuse it loudly when the bound is already reached (REPORT, never a silent
    // drop). `entry` is `{ sessionId, data, inputSeq, inputEpoch }`; the caller normalizes the epoch.
    push(entry) {
      const data = String(entry.data || '');
      const inputEpoch = normalizeInputEpoch(entry.inputEpoch);
      const bytes = Buffer.byteLength(data, 'utf8');
      if (pendingBytes + bytes > maxBytes) {
        sendFailedAck(buildFailedInputAck(entry.sessionId, entry.inputSeq, 'input_queue_full', inputEpoch));
        return false;
      }
      pending.push({ sessionId: entry.sessionId, data, inputSeq: entry.inputSeq, inputEpoch });
      pendingBytes += bytes;
      return true;
    },
    // Write every held frame through the writer, in arrival order. Runs inside `attachSessionProcess`,
    // synchronously, so no later frame can interleave ahead of the held ones.
    drain(writer) {
      if (!pending.length || !writer) return 0;
      const batch = pending;
      pending = [];
      pendingBytes = 0;
      for (const item of batch) writer.write(item.data, { inputSeq: item.inputSeq, inputEpoch: item.inputEpoch });
      return batch.length;
    },
    // The start failed, or the process/session is being torn down, with frames still held -- answer
    // every one with the code that names why (`spawn_failed` / `session_closed`).
    fail(code) {
      if (!pending.length) return 0;
      const batch = pending;
      pending = [];
      pendingBytes = 0;
      for (const item of batch) sendFailedAck(buildFailedInputAck(item.sessionId, item.inputSeq, code, item.inputEpoch));
      return batch.length;
    },
    size() { return pending.length; },
    byteSize() { return pendingBytes; },
  };
}

// The whole host-side route for one `input` control frame, shared verbatim by both hosts:
//   loginBlocked -> failed `login_blocked` (the frame reaches the PTY via inputWriter, not proc.write)
//   writer live  -> write it (the writer's own normal `input-ack` reports it)
//   startBegun   -> hold it on the pre-attach queue (drained by `attachSessionProcess`)
//   otherwise    -> failed `hasProcess ? session_closed : session_not_started`
// The two "is there a session" facts are deliberately separate: the queue keys on "a start was
// accepted" (startBegun), the refusal code keys on "this host believes it owns a PTY" (hasProcess).
// They differ on a handoff-adopted session, where a PTY exists but no `start` ever ran.
// Callers pass `{ queue, writer, ptyClosed, loginBlocked, startBegun, hasProcess }`; the frame's
// `sessionId`/`data`/`inputSeq`/`inputEpoch` may be raw -- the epoch is normalized here.
function handleHostInputFrame({ queue, writer, ptyClosed, loginBlocked, startBegun, hasProcess }, { sessionId, data, inputSeq, inputEpoch }, sendFailedAck) {
  const epoch = normalizeInputEpoch(inputEpoch);
  if (loginBlocked) {
    sendFailedAck(buildFailedInputAck(sessionId, inputSeq, 'login_blocked', epoch));
    return 'login_blocked';
  }
  if (writer && !ptyClosed) {
    writer.write(String(data || ''), { inputSeq, inputEpoch: epoch });
    return 'written';
  }
  if (startBegun && !ptyClosed) {
    queue.push({ sessionId, data, inputSeq, inputEpoch: epoch });
    return 'queued';
  }
  const code = hasProcess ? 'session_closed' : 'session_not_started';
  sendFailedAck(buildFailedInputAck(sessionId, inputSeq, code, epoch));
  return code;
}

module.exports = { PRE_ATTACH_INPUT_MAX_BYTES, buildFailedInputAck, createPreAttachInputQueue, handleHostInputFrame };
