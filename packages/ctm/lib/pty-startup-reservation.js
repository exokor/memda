'use strict';

const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

function typedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function disposeSubscription(subscription) {
  if (!subscription) return;
  if (typeof subscription.dispose === 'function') subscription.dispose();
  else if (typeof subscription === 'function') subscription();
}

/**
 * Claims both PTY event streams immediately after spawn, before the much larger
 * session object is assembled. Startup output is replayed in order when the
 * full handlers attach. This turns the spawn/setup interval into a two-phase
 * transaction: either the handlers commit, or the caller aborts and tears the
 * process down without an unowned lifecycle.
 */
function createPtyStartupReservation(ptyProcess, options = {}) {
  if (!ptyProcess || typeof ptyProcess.onData !== 'function' || typeof ptyProcess.onExit !== 'function') {
    throw typedError('PTY_STARTUP_ADAPTER_INVALID', 'PTY adapter must expose onData and onExit.');
  }
  const maxBufferedBytes = Math.max(
    1,
    Math.floor(Number(options.maxBufferedBytes) || DEFAULT_MAX_BUFFERED_BYTES),
  );
  const onHandlerError = typeof options.onHandlerError === 'function'
    ? options.onHandlerError
    : (error) => setImmediate(() => { throw error; });

  let state = 'reserved';
  let bufferedBytes = 0;
  let overflowed = false;
  let bufferedData = [];
  let bufferedExit = null;
  // Read-only evidence of the exit event the reservation still holds for replay: a frozen shallow
  // copy taken once, at receipt, so a caller that must record what the PTY actually reported before
  // it aborts cannot be fooled by later mutation of the delivered event and never receives a mutable
  // reference to it. `bufferedExit` keeps the original object for the existing attach replay.
  let bufferedExitSnapshot = null;
  let dataHandler = null;
  let exitHandler = null;
  let exitDelivered = false;

  const deliverExit = (event) => {
    if (exitDelivered) return;
    exitDelivered = true;
    const handler = exitHandler;
    Promise.resolve()
      .then(() => (state === 'aborted' ? undefined : handler(event)))
      .catch(onHandlerError);
  };

  let dataSubscription = null;
  let exitSubscription = null;
  try {
    dataSubscription = ptyProcess.onData((chunk) => {
      if (state === 'aborted') return;
      const text = String(chunk || '');
      if (state === 'attached') {
        dataHandler(text);
        return;
      }
      const bytes = Buffer.byteLength(text);
      if (bufferedBytes + bytes > maxBufferedBytes) {
        overflowed = true;
        return;
      }
      bufferedBytes += bytes;
      bufferedData.push(text);
    });
    exitSubscription = ptyProcess.onExit((event) => {
      if (state === 'aborted' || exitDelivered) return;
      if (state === 'attached') {
        deliverExit(event);
        return;
      }
      if (!bufferedExit) bufferedExit = event;
      if (bufferedExit === event && bufferedExitSnapshot === null
        && typeof event === 'object' && event !== null) {
        bufferedExitSnapshot = Object.freeze({ ...event });
      }
    });
  } catch (error) {
    disposeSubscription(dataSubscription);
    disposeSubscription(exitSubscription);
    throw error;
  }

  return {
    attach(handlers = {}) {
      if (state === 'aborted') {
        throw typedError('PTY_STARTUP_RESERVATION_ABORTED', 'PTY startup reservation was aborted.');
      }
      if (state === 'attached') {
        throw typedError('PTY_STARTUP_RESERVATION_ATTACHED', 'PTY startup reservation is already attached.');
      }
      if (typeof handlers.onData !== 'function' || typeof handlers.onExit !== 'function') {
        throw typedError('PTY_STARTUP_HANDLER_INVALID', 'PTY startup handlers must include onData and onExit.');
      }
      if (overflowed) {
        throw typedError(
          'PTY_STARTUP_BUFFER_OVERFLOW',
          `PTY emitted more than ${maxBufferedBytes} bytes before session setup committed.`,
        );
      }

      dataHandler = handlers.onData;
      exitHandler = handlers.onExit;
      state = 'attached';
      const pendingData = bufferedData;
      const pendingExit = bufferedExit;
      bufferedData = [];
      bufferedExit = null;
      bufferedExitSnapshot = null;
      for (const chunk of pendingData) dataHandler(chunk);
      if (pendingExit) deliverExit(pendingExit);
      return { bufferedBytes, earlyExit: !!pendingExit };
    },

    abort() {
      if (state === 'aborted') return false;
      state = 'aborted';
      bufferedData = [];
      bufferedExit = null;
      bufferedExitSnapshot = null;
      dataHandler = null;
      exitHandler = null;
      disposeSubscription(dataSubscription);
      disposeSubscription(exitSubscription);
      return true;
    },

    status() {
      return Object.freeze({
        state,
        bufferedBytes,
        overflowed,
        earlyExit: !!bufferedExit || exitDelivered,
      });
    },

    /**
     * Read-only evidence of the exit event this reservation is still holding for replay: the full
     * event metadata as received, or null when no exit is buffered (none yet, already replayed by
     * `attach`, or discarded by `abort`). Purely observational — it never consumes the event,
     * replays it, or changes status/stream/attach/abort/disposal, and the returned object is frozen
     * and detached from the event `attach` replays.
     */
    getBufferedExitEvent() {
      return bufferedExitSnapshot;
    },
  };
}

function ptyStartupCommitComplete(session, attempt) {
  return !!session
    && !!attempt
    && !!session.ptyProcess
    && session.ptyProcess === attempt.ptyProcess
    && session._ptyLifecycleAttached === true
    && attempt.attached === true;
}

module.exports = {
  DEFAULT_MAX_BUFFERED_BYTES,
  createPtyStartupReservation,
  ptyStartupCommitComplete,
};
