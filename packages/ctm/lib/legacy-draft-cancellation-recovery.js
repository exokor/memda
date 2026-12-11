'use strict';

const path = require('node:path');
const { createMediaJournalControlReader } = require('./media-journal-control-reader');

function unavailable(cause) {
  return Object.assign(new Error('Pending image cancellation recovery is unavailable', { cause }), {
    code: 'CTM_MEDIA_JOURNAL_UNAVAILABLE',
  });
}

// One recovery scope per logical DB handle and journal directory. No new SQL owner: the caller
// supplies the same worker projector used by the write-behind store. Neither journal nor cursor
// is advanced, because unrelated content must remain available to its ordinary replay owner.
function createLegacyDraftCancellationRecovery({ getDirectory, getContext, projectEntry }) {
  for (const callback of [getDirectory, getContext, projectEntry]) {
    if (typeof callback !== 'function') throw new TypeError('Cancellation recovery requires callbacks');
  }
  let scope = null;
  let operation = null;
  let retired = false;
  let closing = null;

  function binding() {
    const context = getContext();
    const directory = getDirectory();
    if (!context || !directory) throw new Error('Cancellation recovery has no open storage context');
    return { context, directory: path.resolve(directory) };
  }

  function assertCurrent(owner) {
    if (retired || owner !== scope) throw new Error('Cancellation recovery scope is retired');
    const current = binding();
    if (current.context !== owner.context || current.directory !== owner.directory) {
      throw new Error('Cancellation recovery storage context changed');
    }
  }

  async function closeReader(owner) {
    if (!owner?.reader) return;
    await owner.reader.close();
    owner.reader = null; // Retain an unconfirmed resource owner on failure, not just its descriptor.
  }

  async function recover(current) {
    await closeReader(scope);
    const owner = scope = { ...current, reader: null, ready: false };
    assertCurrent(owner);
    const reader = owner.reader = createMediaJournalControlReader({
      directory: owner.directory, assertCurrent: () => assertCurrent(owner),
    });
    let records;
    let failed = false;
    let failure;
    try { records = await reader.read(); }
    catch (error) { failed = true; failure = error; }
    try { await closeReader(owner); }
    catch (error) {
      throw failed
        ? new AggregateError([failure, error], 'Cancellation recovery and reader cleanup failed', { cause: failure })
        : error;
    }
    if (failed) throw failure;
    // Close every read handle BEFORE the first SQL projection. A partial projection remains
    // idempotently retryable through applyMediaJournalEntry; it is never a completed recovery.
    for (const { entry } of records) {
      assertCurrent(owner);
      const result = await projectEntry(entry, { urgent: true });
      assertCurrent(owner);
      if (typeof result?.cancelled !== 'boolean' || typeof result?.sessionEnded !== 'boolean'
          || result.cancelled === result.sessionEnded) {
        throw new TypeError('Cancellation projection did not confirm a durable cancellation or ended session');
      }
    }
    assertCurrent(owner);
    owner.ready = true;
  }

  function prepare() {
    try {
      if (retired) throw new Error('Cancellation recovery is closed');
      const current = binding();
      if (operation) return operation;
      if (scope?.ready && scope.context === current.context && scope.directory === current.directory) {
        return Promise.resolve();
      }
      operation = recover(current).catch(error => { throw unavailable(error); })
        .finally(() => { operation = null; });
      return operation;
    } catch (error) {
      return Promise.reject(unavailable(error));
    }
  }

  function close() {
    retired = true;
    if (closing) return closing;
    closing = (async () => {
      // Already delivered operational errors are not shutdown failures. Unconfirmed handles
      // remain owned and closeReader must still report them. No race against a timeout here.
      if (operation) await operation.catch(() => { /* expected: admitted caller receives the failure */ });
      await closeReader(scope);
      scope = null;
    })().finally(() => { closing = null; });
    return closing;
  }

  return { prepare, close };
}

module.exports = { createLegacyDraftCancellationRecovery };
