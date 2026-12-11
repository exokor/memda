#!/usr/bin/env node
'use strict';

// Adopt v2 conversation partitions that a Codex rollout wrote under its own thread id
// (the "self-link partition") before the thread -> CTM session link existed. Adoption deletes
// the partition and the source's byte cursors in one firehose transaction
// (lib/conversation-self-link-adoption.js); the next CTM boot / incremental import replays
// each rollout from byte 0 under the owner key. This CLI reads no rollout and imports nothing.
//
//   node bin/conversation-adopt-self-links.js --db <task-manager.db> --core <core.db> [--apply] [--limit N] [--force]
//
// Dry run by default: both files are opened readonly and one JSON line per partition is
// printed with action 'would-adopt'. --apply opens the firehose database read-write
// (core stays readonly) and prints 'adopted' or 'skipped:<reason>' per partition.
// --force runs --apply even when the database looks like a live primary's.
//
// ABSOLUTE RULE: Run it against a STOPPED CTM or a copy. NEVER against ports 3456/3457's
// live database without stopping CTM first.
//
// Exit codes: 0 success, 2 refusal (bad args, missing file, looks live), 1 error.

const fs = require('node:fs');
const path = require('node:path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { sweepSelfLinkedConversationPartitions } = require('../lib/conversation-self-link-adoption');

function arg(name, fallback = '') {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value != null && !value.startsWith('--') ? value : fallback;
}
const has = (name) => process.argv.includes(name);

// A WAL sidecar that is being actively written is the cheap, honest signal that another
// process (the primary) owns this database.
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

function refuse(message) {
  console.error(`ERROR: ${message}`);
  process.exit(2);
}

function main() {
  const dbArg = String(arg('--db') || '').trim();
  const coreArg = String(arg('--core') || '').trim();
  if (!dbArg) refuse('--db <task-manager.db> is required');
  if (!coreArg) refuse('--core <core.db> is required');
  const dbPath = path.resolve(dbArg);
  const corePath = path.resolve(coreArg);
  for (const p of [dbPath, corePath]) if (!fs.existsSync(p)) refuse(`db not found: ${p}`);
  const apply = has('--apply');
  const limitRaw = arg('--limit');
  const limit = limitRaw ? Number(limitRaw) : 1000;
  if (!Number.isFinite(limit) || limit < 0) refuse(`--limit must be a non-negative number: ${limitRaw}`);
  if (apply && looksLive(dbPath) && !has('--force')) {
    console.error(`ERROR: ${dbPath} looks like a LIVE database (recent -wal writes).`);
    console.error('       Stop CTM and re-run, work on a copy, or pass --force.');
    process.exit(2);
  }

  const Database = loadSqliteDriver({ source: 'conversation-adopt-self-links' });
  const db = new Database(dbPath, apply ? {} : { readonly: true });
  const coreDb = new Database(corePath, { readonly: true });
  try {
    db.pragma('busy_timeout = 30000');
    coreDb.pragma('busy_timeout = 30000');
    const result = sweepSelfLinkedConversationPartitions(db, {
      coreDb, apply, limit, log: (line) => console.error(line),
    });
    const skippedById = new Map(result.skipped.map((s) => [s.agentSessionId, s.reason]));
    for (const p of result.partitions) {
      const action = !apply
        ? (p.sourcePresent ? 'would-adopt' : 'skip:source-missing')
        : (skippedById.has(p.agentSessionId) ? `skipped:${skippedById.get(p.agentSessionId)}` : 'adopted');
      console.log(JSON.stringify({
        agentSessionId: p.agentSessionId, ownerCtmSessionId: p.ownerCtmSessionId, provider: p.provider,
        jsonlPath: p.jsonlPath, sourcePresent: p.sourcePresent,
        placements: p.placements, textItems: p.textItems, hasGeneration: p.hasGeneration, action,
      }));
    }
    console.log(JSON.stringify({
      summary: true, dryRun: !apply, candidates: result.candidates, adopted: result.adopted,
      skipped: result.skipped.length,
    }));
  } finally {
    db.close();
    coreDb.close();
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    // REPORT: print the failure and exit 1; nothing is retried.
    console.error(`[adopt-self-links] ${error && error.message ? error.message : error}`);
    process.exit(1);
  }
}

module.exports = { looksLive };
