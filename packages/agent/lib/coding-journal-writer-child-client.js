'use strict';

const path = require('node:path');
const { fork } = require('node:child_process');

const CHILD_PATH = path.resolve(__dirname, '..', 'workers', 'coding-journal-writer-child.js');
const DEFAULT_TIMEOUT_MS = 10 * 1000;
const MAX_ENTRY_BYTES = 512 * 1024;

const SAFE_ENV_KEYS = [
  'HOME',
  'PATH',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'NODE_ENV',
  'MEMDA_SQLITE_STORAGE_POLICY',
  'MEMDA_SQLITE_BUSY_TIMEOUT_MS',
  'MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS',
  'MEMDA_BRAIN_BOOT_LOCK_WAIT_MS',
  'MEMDA_SQLITE_SYNCHRONOUS',
  'MEMDA_SQLITE_WAL_AUTOCHECKPOINT_PAGES',
];

function buildJournalWriterEnv(dbPath, sourceEnv = process.env, { parentSchemaVersion = null, open = 'owner' } = {}) {
  const env = {};
  for (const key of SAFE_ENV_KEYS) {
    if (sourceEnv[key] != null && sourceEnv[key] !== '') env[key] = String(sourceEnv[key]);
  }
  env.MEMDA_PROCESS_ROLE = 'coding-journal-writer-child';
  // This child is the ONLY
  // journal path left when getSharedBrainOwnerClient() returns null — stop hooks
  // and standalone lifecycle processes have no owner IPC channel to bridge to
  // (the owner IPC bridge needs process.send), so the owner grant is kept
  // rather than removed. It is paired with a
  // code-generation check in the child: the spawner states the schema version
  // ITS loaded code is at, and the child refuses unless its own ladder and the
  // database on disk both agree with that number. A child running newer code
  // than its spawner therefore refuses instead of migrating the file out from
  // under the process that owns it (a schema-version skew incident). The number is
  // supplied by the caller (coding/session-journal.js) because packages/agent/lib may
  // not import packages/agent/brain.js.
  // `open` is the caller's explicit choice: the journal child needs the owner grant,
  // every other user of this builder (the hook ingest child) must ask for 'readonly'
  // and gets no schema grant at all.
  env.MEMDA_BRAIN_OPEN = open === 'readonly' ? 'readonly' : 'owner';
  if (env.MEMDA_BRAIN_OPEN === 'owner' && Number.isInteger(parentSchemaVersion) && parentSchemaVersion > 0) {
    env.MEMDA_PARENT_SCHEMA_VERSION = String(parentSchemaVersion);
  }
  env.MEMDA_DATA_DIR = path.dirname(path.resolve(dbPath));
  env.MEMDA_DB_BACKEND = 'sqlite';
  env.MEMDA_DB_SHADOW_SAMPLE = '0';
  return env;
}

function writeJournalEntryInChild(entry, options = {}) {
  const dbPath = String(options.dbPath || '').trim();
  if (!dbPath || dbPath.length > 4096) {
    return Promise.reject(new Error('One-shot journal writer requires a bounded dbPath'));
  }
  let entryJson;
  try { entryJson = JSON.stringify(entry || {}); }
  catch { return Promise.reject(new Error('One-shot journal entry must be JSON serializable')); }
  if (Buffer.byteLength(entryJson, 'utf8') > MAX_ENTRY_BYTES) {
    return Promise.reject(new Error(`One-shot journal entry exceeds ${MAX_ENTRY_BYTES} bytes`));
  }

  const timeoutMs = Math.max(1, Math.min(60 * 1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const forkImpl = options.forkImpl || fork;
  let child;
  try {
    child = forkImpl(CHILD_PATH, [], {
      cwd: path.resolve(__dirname, '..'),
      env: buildJournalWriterEnv(dbPath, options.env || process.env, {
        parentSchemaVersion: options.parentSchemaVersion ?? null,
      }),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'json',
    });
  } catch (error) {
    // A fork that threw synchronously returned no child, so this call owns
    // nothing to watch and nothing to terminate — reject with the original value.
    return Promise.reject(error);
  }

  return new Promise((resolve, reject) => {
    // The application result (one reply envelope) and the native lifecycle
    // (exit/close) are two separate facts about the same child. Only the child's
    // own 'close' finalizes this operation — a reply envelope or 'exit' alone
    // leaves the operation pending, because the child may still be running (or
    // may still die badly) after either one.
    let replied = false;
    let replyResult = null;
    let failed = false; // explicit Boolean: a falsy thrown value is still a failure
    let failure = null;
    let nativeExited = false; // 'exit' seen: the process is gone, its stdio is not necessarily closed
    let nativeClosed = false; // 'close' seen: the only fact that finalizes this operation
    let terminationRequested = false;
    let settled = false;

    const recordFailure = (error) => {
      // The FIRST failure wins, verbatim (identity and value): later errors, the
      // deadline and a nonzero native close must never replace it.
      if (failed) return;
      failed = true;
      failure = error;
    };
    const requestTermination = () => {
      if (terminationRequested) return;
      // Marked BEFORE kill: an 'error' emitted by the kill call itself must not
      // re-enter here and signal the same child twice.
      terminationRequested = true;
      if (nativeExited || nativeClosed) return; // never signal after the native exit/close was observed
      try { child.kill('SIGKILL'); }
      catch { /* expected: the child may already be gone; a throwing kill neither relinquishes ownership nor proves closure — the operation still joins the child's actual close below */ }
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
      child.off('close', onClose);
    };
    const settle = (fn, value) => {
      if (settled) return false;
      settled = true;
      cleanup();
      fn(value);
      return true;
    };
    const onMessage = (message) => {
      if (!message || message.type !== 'coding-journal-result') return; // unrelated envelope
      if (replied) return; // first valid result wins; duplicate and late envelopes are ignored
      replied = true;
      if (message.ok) { replyResult = message.result || null; return; }
      const error = new Error(String(message.error || 'One-shot journal writer failed').slice(0, 500));
      if (message.code) error.code = String(message.code).slice(0, 100);
      recordFailure(error);
    };
    const onError = (error) => {
      // A process/IPC error is a failure but not a closure: the operation keeps
      // waiting for the child's own close, and this first failure is preserved.
      recordFailure(error);
      requestTermination();
    };
    // 'exit' only records that the process is gone; the verdict reads the close
    // event's own (code, signal), so exit and close can never be conflated.
    const onExit = () => { nativeExited = true; };
    const onClose = (code, signal) => {
      nativeClosed = true;
      // A falsy thrown value must not be laundered into a success: the boolean,
      // not the value, says whether a failure happened.
      if (failed) { settle(reject, failure); return; }
      const suffix = signal ? `signal ${signal}` : `code ${code}`;
      if (!replied) { settle(reject, new Error(`One-shot journal writer exited before replying (${suffix})`)); return; }
      if (code === 0 && signal === null) { settle(resolve, replyResult); return; }
      // Replied, then died badly: the reply alone is not proof the write survived.
      const error = new Error(`One-shot journal writer exited after replying (${suffix})`);
      error.code = 'MEMDA_JOURNAL_WRITER_EXIT';
      settle(reject, error);
    };
    const timer = setTimeout(() => {
      const error = new Error(`One-shot journal writer timed out after ${timeoutMs}ms`);
      error.code = 'MEMDA_JOURNAL_WRITER_TIMEOUT';
      recordFailure(error); // only the first failure is kept; the deadline joins the close
      requestTermination();
    }, timeoutMs);

    child.on('message', onMessage);
    child.on('error', onError);
    child.on('exit', onExit);
    child.on('close', onClose);
    try {
      child.send({
        type: 'persist-coding-journal',
        dbPath: path.resolve(dbPath),
        entry: JSON.parse(entryJson),
      });
      // A false return is IPC backpressure, never a failure or a cancellation.
    } catch (error) {
      recordFailure(error);
      requestTermination();
    }
  });
}

module.exports = {
  CHILD_PATH,
  DEFAULT_TIMEOUT_MS,
  MAX_ENTRY_BYTES,
  buildJournalWriterEnv,
  writeJournalEntryInChild,
};
