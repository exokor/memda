'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const { installParentDeathWatch } = require('../lib/parent-death');

let handled = false;
// Tracked at module scope so the parent-death backstop can close whatever
// brain handle the in-flight request opened, even though `brain` itself is
// local to the message handler below.
let openBrain = null;

// This child keeps an explicit owner grant (MEMDA_BRAIN_OPEN=owner),
// so it is the one non-owner role that can still migrate. That grant is only
// safe while the child's code, its spawner's code, and the database on disk are
// all the same generation — otherwise a child that loaded newer code from disk
// would migrate the file the spawner is still using. Refuse, loudly and
// non-zero, rather than migrate.
function assertParentSchemaGeneration(brain, dbPath) {
  const fs = require('node:fs');
  const { intFlag } = require('../lib/env-flags');
  const parentVersion = intFlag('MEMDA_PARENT_SCHEMA_VERSION', 0);
  const fail = (detail) => {
    const error = new Error(`One-shot journal writer refused: ${detail}`);
    error.code = 'BRAIN_SCHEMA_GENERATION_MISMATCH';
    throw error;
  };
  if (!Number.isInteger(parentVersion) || parentVersion <= 0) {
    fail('MEMDA_PARENT_SCHEMA_VERSION is missing — the spawner must state its schema generation');
  }
  if (brain.SCHEMA_VERSION !== parentVersion) {
    fail(`child code is at schema v${brain.SCHEMA_VERSION}, spawner is at v${parentVersion}`);
  }
  if (!fs.existsSync(dbPath)) return; // no database yet: nothing can be ahead of the spawner
  const Database = require('better-sqlite3');
  const probe = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 100 });
  let dbVersion = 0;
  try { dbVersion = probe.pragma('user_version', { simple: true }) || 0; }
  finally { try { probe.close(); } catch { /* expected: best-effort close of the version probe; the value is already read */ } }
  if (dbVersion !== parentVersion) {
    fail(`database is at schema v${dbVersion}, spawner is at v${parentVersion}`);
  }
}

async function reply(message) {
  if (!process.connected || typeof process.send !== 'function') return;
  await new Promise((resolve) => {
    try { process.send(message, resolve); }
    catch { resolve(); }
  });
}

// This is a one-shot worker that can sit idle awaiting its single message.
// If the daemon dies before sending it (or mid-write), there is no other
// exit path — install the backstop before anything else so an orphaned
// instance can't hold the WAL open indefinitely.
const parentDeathWatch = installParentDeathWatch({
  label: 'coding-journal-writer-child',
  onShutdown: async () => {
    if (!openBrain) return;
    try { await openBrain.shutdownDb({ force: true, timeoutMs: 1000 }); } catch { /* expected: parent-death backstop teardown — the process is exiting either way, and there is no channel left to report a failed shutdown to */ }
  },
});

process.once('message', async (message) => {
  if (handled) return;
  handled = true;
  let brain = null;
  try {
    if (!message || message.type !== 'persist-coding-journal') {
      throw new Error('Unsupported one-shot journal writer message');
    }
    const dbPath = String(message.dbPath || '').trim();
    if (!dbPath || dbPath.length > 4096) throw new Error('Invalid one-shot journal dbPath');
    const entry = message.entry;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid one-shot journal entry');
    }

    brain = require('../brain');
    assertParentSchemaGeneration(brain, dbPath);
    openBrain = brain;
    brain.initDb(dbPath);
    const { persistBuiltJournalEntry } = require('../coding/session-journal');
    const result = persistBuiltJournalEntry(brain, entry);
    await brain.shutdownDb({ force: true, timeoutMs: 2000 });
    openBrain = null;
    await reply({ type: 'coding-journal-result', ok: true, result: result || null });
  } catch (error) {
    if (brain) {
      try { await brain.shutdownDb({ force: true, timeoutMs: 1000 }); } catch { /* expected: this is the error path's DB cleanup; shutdownDb can throw or hit its 1s force timeout on a half-open handle, and the original `error` — not this teardown failure — is what the parent must see in the reply below */ }
    }
    openBrain = null;
    if (error?.code === 'BRAIN_SCHEMA_GENERATION_MISMATCH' || error?.code === 'SQLITE_OWNER_VIOLATION') {
      console.error(`[coding-journal-writer-child] ${String(error.message || error).slice(0, 300)}`);
      process.exitCode = 1; // the refusal must be visible in the exit status, not only in the reply
    }
    await reply({
      type: 'coding-journal-result',
      ok: false,
      error: String(error?.message || error || 'One-shot journal writer failed').slice(0, 500),
      code: error?.code ? String(error.code).slice(0, 100) : undefined,
    });
  } finally {
    // The watch is a backstop for a parent that dies mid-write, so it stays
    // armed for as long as this child is doing work. On our OWN completed
    // request path it must be disarmed immediately BEFORE this self-initiated
    // disconnect: otherwise our own disconnect looks like parent death to the
    // watch, whose shutdown hook calls exit(0) and erases the exit status set
    // above (a schema/owner refusal must leave the process exiting 1, not 0).
    parentDeathWatch.stop();
    try { process.disconnect(); } catch { /* expected: process.disconnect() throws ERR_IPC_DISCONNECTED when the parent already closed the channel after taking the reply; this one-shot worker is finished either way and exits when the loop drains */ }
  }
});
