'use strict';

// One chooser for the coding-journal write path: an explicit dispatcher wins,
// then the daemon's shared brain-owner client, then the bounded one-shot child
// this process owns. Choosing a route resolves no brain DB path, starts no
// child and creates no brain — those stay inside the later persistence
// callback. The explicit dispatcher option is captured once, so a caller's
// accessor property is read exactly once.
function selectJournalDispatcher(options = {}, { createJournalWriteDispatcher, defaultBrainDbPath }) {
  const explicitDispatcher = options.dispatcher;
  if (explicitDispatcher) return Object.freeze({
    dispatcher: explicitDispatcher, defaultAwaitTerminalJournal: true,
  });
  const { getSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
  const shared = getSharedBrainOwnerClient();
  if (shared) return Object.freeze({
    dispatcher: createJournalWriteDispatcher({ client: shared }),
    defaultAwaitTerminalJournal: false,
  });
  // Stop hooks and standalone lifecycle processes cannot see the daemon's
  // process-local singleton. The bounded one-shot child owns SQLite and keeps
  // this process free from better-sqlite3 teardown hazards.
  const { writeJournalEntryInChild } = require('../lib/coding-journal-writer-child-client');
  const dispatcher = createJournalWriteDispatcher({
    client: {
      persistCodingJournal(entry) {
        const dbPath = options.dbPath || defaultBrainDbPath(options.env);
        // No daemon is actually serving a brain (no explicit dbPath, no
        // MEMDA_DATA_DIR, no live-data instance-id.json) — never spawn the
        // one-shot child, which holds an owner grant and would create/migrate
        // the phantom ~/.memda/data brain. Write nothing; skip loudly.
        if (!dbPath) {
          console.error('[memda] coding journal write skipped: reason=no_served_brain (no daemon-served brain to write to)');
          return Promise.resolve({ ok: true, skipped: true, reason: 'no_served_brain' });
        }
        return writeJournalEntryInChild(entry, {
          dbPath,
          // State THIS process's schema generation so the fresh-code child
          // refuses rather than migrating the brain out from under us.
          parentSchemaVersion: require('../brain').SCHEMA_VERSION,
          timeoutMs: options.timeoutMs,
          forkImpl: options.forkImpl,
          env: options.env,
        });
      },
    },
  });
  return Object.freeze({ dispatcher, defaultAwaitTerminalJournal: true });
}

module.exports = { selectJournalDispatcher };
