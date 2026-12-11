#!/usr/bin/env node
'use strict';

// Re-ingest ONE session's
// transcripts into the durable conversation store, on demand.
//
// Why this exists instead of a PARSER_VERSION bump: a bump re-ingests every
// source on the next touch of any file — a whole-install re-import to give one
// old session its reasoning, narration and activity lines back. This CLI resets
// only that session's v2 ingest cursors and replays its own sources.
//
//   node bin/conversation-reingest.js --db <path> --session <ctmSessionId> [--dry-run] [--force]
//
// --dry-run prints what would be reset and re-ingested, writes nothing.
// --force  runs even when the database looks like a live primary's.
//
// Run it against a STOPPED CTM or a copy. NEVER against ports 3456/3457's
// live database without stopping CTM first.

const fs = require('node:fs');
const path = require('node:path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { prepareHistoryLifetimeForOfflineWrite } = require('../lib/migrations/v44-conversation-history-lifetime');
const transcriptStore = require('../lib/transcript-store');
const { transcriptCursorSourceId } = require('../lib/transcript-source-identity');

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value != null && !value.startsWith('--') ? value : fallback;
}
const has = (name) => process.argv.includes(name);

function itemCounts(db, sessionId) {
  const rows = db.prepare(`
    SELECT kind, COUNT(*) AS n
      FROM conversation_text_items_v2
     WHERE session_id=?
     GROUP BY kind
     ORDER BY kind
  `).all(sessionId);
  const total = rows.reduce((sum, row) => sum + Number(row.n || 0), 0);
  return { total, byKind: Object.fromEntries(rows.map((row) => [row.kind, Number(row.n || 0)])) };
}

// A WAL sidecar that is being actively written is the cheap, honest signal that
// some other process (the primary) owns this database. `--force` is the escape
// hatch for a copy whose sidecar was carried along.
function looksLive(dbPath) {
  try {
    const wal = fs.statSync(`${dbPath}-wal`);
    return wal.size > 0 && (Date.now() - wal.mtimeMs) < 60_000;
  } catch {
    /* expected: no -wal sidecar (or an unstattable one) means nobody is writing
       this database right now, which is exactly the "not live" answer. */
    return false;
  }
}

function main() {
  const dbPath = String(arg('--db') || '').trim();
  const sessionId = String(arg('--session') || '').trim();
  if (!dbPath) { console.error('ERROR: --db <path> is required'); process.exit(2); }
  if (!sessionId) { console.error('ERROR: --session <ctmSessionId> is required'); process.exit(2); }
  const resolved = path.resolve(dbPath);
  if (!fs.existsSync(resolved)) { console.error(`ERROR: db not found: ${resolved}`); process.exit(2); }

  const dryRun = has('--dry-run');
  if (!dryRun && looksLive(resolved) && !has('--force')) {
    console.error(`ERROR: ${resolved} looks like a LIVE database (recent -wal writes).`);
    console.error('       Stop CTM and re-run, work on a copy, or pass --force.');
    process.exit(3);
  }

  const Database = loadSqliteDriver({ source: 'conversation-reingest' });
  const db = new Database(resolved, dryRun ? { readonly: true } : {});
  try {
    db.pragma('busy_timeout = 30000');
    const before = itemCounts(db, sessionId);

    const files = db.prepare(`
      SELECT jsonl_path, agent_session_id, provider
        FROM transcript_files
       WHERE ctm_session_id=?
       ORDER BY jsonl_path
    `).all(sessionId);
    if (!files.length) {
      console.error(`ERROR: no transcript_files rows for ctm session ${sessionId}`);
      process.exit(4);
    }

    const sourceIds = [...new Set(files.map((row) => {
      const provider = transcriptStore.normalizeProvider(row.provider, row.jsonl_path);
      return transcriptCursorSourceId(provider, String(row.agent_session_id || '').trim(), row.jsonl_path);
    }))];

    console.log(`[reingest] db=${resolved}`);
    console.log(`[reingest] session=${sessionId} files=${files.length} sources=${sourceIds.join(', ')}`);
    console.log(`[reingest] items before: total=${before.total} ${JSON.stringify(before.byKind)}`);

    if (dryRun) {
      console.log('[reingest] DRY-RUN: would delete the v2 cursors above and re-ingest each file.');
      return;
    }

    prepareHistoryLifetimeForOfflineWrite(db);
    const clearCursor = db.prepare('DELETE FROM conversation_ingest_cursor_v2 WHERE source_id=?');
    db.transaction(() => { for (const sourceId of sourceIds) clearCursor.run(sourceId); })();
    console.log(`[reingest] cleared ${sourceIds.length} v2 ingest cursor(s)`);

    for (const row of files) {
      const filePath = String(row.jsonl_path || '');
      if (!fs.existsSync(filePath)) {
        console.warn(`[reingest] SKIP (missing on disk): ${filePath}`);
        continue;
      }
      // maxBytes: the whole file — this is a deliberate, one-session replay,
      // not the budgeted background lane.
      const size = fs.statSync(filePath).size;
      let offset = -1;
      let guard = 0;
      while (guard < 10_000) {
        guard += 1;
        const result = transcriptStore.ingestJsonlFile(db, {
          filePath,
          agentSessionId: row.agent_session_id,
          ctmSessionId: sessionId,
          provider: row.provider,
          maxBytes: Math.max(1, size),
        });
        if (result.refused) {
          console.warn(`[reingest] refused (${result.refused}): ${filePath}`);
          break;
        }
        if (Number(result.offset) <= offset) break;
        offset = Number(result.offset);
        if (offset >= Number(result.fileSize || size)) break;
      }
      console.log(`[reingest] ingested ${filePath}`);
    }

    const after = itemCounts(db, sessionId);
    console.log(`[reingest] items after:  total=${after.total} ${JSON.stringify(after.byKind)}`);
  } finally {
    db.close();
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[reingest] ${error && error.message ? error.message : error}`);
    process.exit(1);
  }
}

module.exports = { itemCounts, looksLive };
